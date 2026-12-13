package serialstore

import (
	"context"
	"encoding/json/v2"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestEvidenceReadOnlyAndRevision(t *testing.T) {
	root := t.TempDir()
	ctx := t.Context()
	if e, err := LoadEvidence(ctx, root); err != nil || e != nil || HasEvidence(root) {
		t.Fatalf("absent: %v %v", e, err)
	}
	if rev, err := EvidenceRevision(root); rev != "" || err != nil {
		t.Fatalf("absent revision: %v %v", rev, err)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("unexpected writes: %v", err)
	}

	p := mustPlan(t, root, sampleWorkspace("Two", `{"c":{"state":"approved","body":"At the station","note":"private note"}}`))
	if err := p.Save(ctx, root); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path(root, "working.json"), []byte("private draft"), 0600); err != nil {
		t.Fatal(err)
	}
	revision, err := EvidenceRevision(root)
	if err != nil || revision == "" || !HasEvidence(root) {
		t.Fatalf("presence: %v", err)
	}
	e, err := LoadEvidence(ctx, root)
	if err != nil {
		t.Fatal(err)
	}
	if e.Revision != revision || e.Title != "Passenger" || e.SourceHash != p.SourceHash || e.Plan != "Arrive at dusk" || e.Author != "Author" {
		t.Fatal("missing workspace metadata")
	}
	want := []EvidenceCard{{ID: "c", Title: "Jo", Body: "At the station", Kind: "character", Tags: []string{"gate"}, Refs: []EvidenceRef{{Section: "C2", Line: 2}}, State: "approved"}}
	if !reflect.DeepEqual(e.Cards, want) {
		t.Fatalf("overlay mismatch: %+v", e.Cards)
	}
	if b, err := json.Marshal(e); err != nil || strings.Contains(string(b), "private") {
		t.Fatalf("exposed private documents or fields: %v", err)
	}
	if r, err := EvidenceRevision(root); r != revision || err != nil {
		t.Fatal("read changed revision")
	}
	if err := os.WriteFile(path(root, "author-plan.json"), []byte(`{"version":1,"value":{"text":""}}`), 0600); err != nil {
		t.Fatal(err)
	}
	e, err = LoadEvidence(ctx, root)
	if err != nil || e.Revision == revision || e.Plan != "" {
		t.Fatalf("ignored an intentionally cleared plan: %v", err)
	}

	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if e, err := LoadEvidence(canceled, root); !errors.Is(err, context.Canceled) || e != nil {
		t.Fatalf("ignored cancellation: %v", err)
	}
	if err := os.WriteFile(path(root, "author-plan.json"), []byte(`{"version":1,"value":{"text":null}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if e, err := LoadEvidence(ctx, root); !errors.Is(err, ErrConflict) || e != nil {
		t.Fatalf("invalid plan accepted: %v", err)
	}
}

func TestEvidenceReviewBoundaries(t *testing.T) {
	for _, tc := range []struct{ review, state, body string }{
		{`{}`, "pending", "Lost"},
		{`{"c":{"state":"pending","body":"private edit","note":"private note"}}`, "pending", "Lost"},
		{`{"c":{"state":"approved","note":"private note"}}`, "approved", "Lost"},
		{`{"c":{"state":"rejected","body":"private edit","note":"private note"}}`, "rejected", ""},
	} {
		root := t.TempDir()
		if err := mustPlan(t, root, sampleWorkspace("Two", tc.review)).Save(t.Context(), root); err != nil {
			t.Fatal(err)
		}
		e, err := LoadEvidence(t.Context(), root)
		if err != nil || len(e.Cards) != 1 || e.Cards[0].State != tc.state || e.Cards[0].Body != tc.body {
			t.Fatalf("unexpected %s review: %v", tc.state, err)
		}
	}
}

func TestEvidenceRejectsCorruptionAndSymlink(t *testing.T) {
	root := t.TempDir()
	for _, review := range []string{`{}`, `{"c":{"state":"rejected","note":""}}`} {
		if err := mustPlan(t, root, sampleWorkspace("Two", review)).Save(t.Context(), root); err != nil {
			t.Fatal(err)
		}
	}
	h := storedHead(t, root)
	if h.Previous == nil {
		t.Fatal("missing prior overlay")
	}
	h.Current.Reviews.Digest = strings.Repeat("0", 64)
	content, err := json.Marshal(h)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path(root, headPath), content, 0600); err != nil {
		t.Fatal(err)
	}
	if e, err := LoadEvidence(t.Context(), root); !errors.Is(err, ErrConflict) || e != nil {
		t.Fatalf("resurrected prior overlay: %v", err)
	}
	other := t.TempDir()
	if err := os.Symlink(filepath.Join(root, "extensions"), filepath.Join(other, "extensions")); err != nil {
		t.Skip(err)
	}
	if e, err := LoadEvidence(t.Context(), other); err == nil || e != nil || HasEvidence(other) {
		t.Fatal("followed symlink")
	}
}

func TestEvidenceLineAndContentsOrder(t *testing.T) {
	root := t.TempDir()
	source := "A\r\n\nB\r C \r\nX\r\nY\nFirst\r\n\rSecond"
	payload := []byte(`{"format":"serial-studio/workspace","version":1,"title":"Two editions","author":"","plan":"","sourceHash":"` + digest([]byte(source)) + `",
	"sections":[{"id":"C7","title":"A","arc":"","start":1,"text":"A\r\n\n"},
	{"id":"C8","title":"B","arc":"","start":3,"text":"B\r C \r\n"},
	{"id":"E2","title":"X","arc":"","start":5,"text":"X\r\nY\n"},
	{"id":"V1","title":"Book I","arc":"","start":7,"text":"First\r\n\rSecond"}],
	"cards":[{"id":"second","kind":"contents","title":"2","body":"","tags":[],"refs":[{"s":"E2","l":5},{"s":"V1","l":9},{"s":"C8","l":3},{"s":"C8","l":4}]},
	{"id":"first","kind":"contents","title":"1","body":"","tags":[],"refs":[{"s":"V1","l":7},{"s":"C7","l":1}]}],"reviews":{}}`)
	if err := mustPlan(t, root, payload).Save(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	e, err := LoadEvidence(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		section string
		line    int
		want    string
		ok      bool
	}{
		{"C7", 1, "A", true}, {"C7", 2, "", true}, {"C7", 3, "", false}, {"C8", 2, "", false},
		{"C8", 3, "B", true}, {"C8", 4, " C ", true}, {"E2", 6, "Y", true}, {"V1", 9, "Second", true},
		{"V1", 10, "", false}, {"C7", 0, "", false},
	} {
		if got, ok := e.Line(tc.section, tc.line); tc.ok != ok || got != tc.want {
			t.Fatalf("%s L%d: %q %v", tc.section, tc.line, got, ok)
		}
	}
	want := []EvidenceChapter{{SourceID: "C7", Title: "First", Volume: "Book I"}, {SourceID: "E2", Title: "Second", Volume: "Book I", Alternatives: []string{"C8"}}}
	if !reflect.DeepEqual(e.Chapters(), want) {
		t.Fatalf("unexpected order: %+v", e.Chapters())
	}
	e.Cards[0].Refs[1].Line = 7
	if e.Chapters() != nil {
		t.Fatal("accepted duplicate anchor")
	}
	e.Cards = e.Cards[1:]
	if e.Chapters() != nil {
		t.Fatal("accepted incomplete contents")
	}
	e.Sections = e.Sections[:3]
	e.Sections = append(e.Sections, EvidenceSection{ID: "F3"}, EvidenceSection{ID: "S3"}, EvidenceSection{ID: "Extra", Arc: " Afterword "})
	want = []EvidenceChapter{{SourceID: "C7", Title: "A"}, {SourceID: "C8", Title: "B"}, {SourceID: "Extra", Title: "Extra", Volume: "Afterword"}}
	if !reflect.DeepEqual(e.Chapters(), want) {
		t.Fatalf("plain source mapping: %+v", e.Chapters())
	}
}
