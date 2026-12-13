package serialstore

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"denova/internal/revisionfile"
)

func sampleWorkspace(text, review string) []byte {
	return []byte(`{"format":"serial-studio/workspace","version":1,"title":"Passenger","author":"Author","plan":"Arrive at dusk","sourceHash":"` + digest([]byte("One\r\n"+text)) + `","sections":[{"id":"C1","title":"One","arc":"","start":1,"text":"One\r\n"},{"id":"C2","title":"Two","arc":"","start":2,"text":"` + text + `"}],"cards":[{"id":"c","kind":"character","title":"Jo","body":"Lost","tags":["gate"],"refs":[{"s":"C2","l":2}]}],"reviews":` + review + `,"extra":{"edition":"A"}}`)
}

func mustPlan(t *testing.T, root string, payload []byte) *Plan {
	t.Helper()
	p, err := Prepare(root, payload)
	if err != nil {
		t.Fatal(err)
	}
	p.Receipt("volumes", 2, 1, 0)
	return p
}

func storedHead(t *testing.T, root string) head {
	t.Helper()
	file, err := read(root, headPath)
	var h head
	if err != nil || json.Unmarshal(file.Content, &h) != nil || !h.Current.valid() {
		t.Fatalf("invalid storage head: %v", err)
	}
	return h
}

func TestWorkspaceSaveReplayAndLocalReview(t *testing.T) {
	root := t.TempDir()
	data := sampleWorkspace("Two", `{"c":{"state":"approved","note":"Local"}}`)
	initial := mustPlan(t, "", data)
	blank := mustPlan(t, root, data)
	if initial.Revision != blank.Revision || blank.ExistingHash != "" || blank.Cards != 1 || blank.Sections != 2 {
		t.Fatal("invalid preview")
	}
	if entries, _ := os.ReadDir(root); len(entries) != 0 {
		t.Fatal("preview wrote files")
	}
	if err := initial.Save(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	h := storedHead(t, root)
	if h.Previous != nil || h.Current.Reviews.Inline == "" || len(h.Current.Book.Blocks) != 1 {
		t.Fatal("unexpected storage format")
	}
	b, err := restore(t.Context(), root, h.Current.Book)
	if err != nil || !bytes.Contains(b, []byte(`"extra":{"edition":"A"}`)) || bytes.Contains(b, []byte(`"reviews"`)) {
		t.Fatalf("book separation: %v", err)
	}
	native, err := read(root, receiptPath)
	if err != nil || !bytes.Contains(native.Content, []byte(`"layout":"volumes"`)) {
		t.Fatal("missing native receipt")
	}
	replay := mustPlan(t, root, data)
	if replay.Kept != 0 || replay.ExistingHash != initial.SourceHash || replay.Revision == initial.Revision {
		t.Fatal("exact replay counted as conflict")
	}
	for _, payload := range [][]byte{data, sampleWorkspace("Two", `{"c":{"note":"Local","state":"approved"}}`)} {
		q := mustPlan(t, root, payload)
		if q.Kept != 0 || q.Revision != replay.Revision {
			t.Fatal("non-deterministic replay")
		}
		if err := q.Save(t.Context(), root); err != nil {
			t.Fatal(err)
		}
	}
	if next := mustPlan(t, root, data); next.Revision != replay.Revision {
		t.Fatal("no-op replay changed state")
	}
	local := []byte(`{"version":1,"value":{"text":"Home"}}`)
	if err := os.WriteFile(path(root, "author-plan.json"), local, 0600); err != nil {
		t.Fatal(err)
	}
	if err := replay.Save(t.Context(), root); !errors.Is(err, revisionfile.ErrRevisionConflict) {
		t.Fatalf("stale preview accepted: %v", err)
	}
	update := mustPlan(t, root, sampleWorkspace("Two", `{"c":{"state":"rejected","note":"Incoming"}}`))
	if update.Kept != 2 || !bytes.Contains(update.reviews, []byte("Local")) {
		t.Fatal("lost local review or plan")
	}
	if err := update.Save(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if saved, _ := read(root, "author-plan.json"); !bytes.Equal(saved.Content, local) {
		t.Fatal("overwrote local plan")
	}
	if _, err := Prepare(root, bytes.ReplaceAll(data, []byte("Lost"), []byte("Found"))); !errors.Is(err, ErrConflict) {
		t.Fatalf("review attached to changed card: %v", err)
	}
	if _, err := Prepare(root, sampleWorkspace("Other", `{}`)); !errors.Is(err, ErrDifferentBook) {
		t.Fatal(err)
	}
}

func TestWorkspaceCorruptionAndReplay(t *testing.T) {
	root := t.TempDir()
	data := sampleWorkspace("Two", `{}`)
	for _, edit := range [][2]string{
		{`"title":"Passenger"`, `"Title":"Shadow","title":"Passenger"`},
		{`"l":2`, `"l":3`}, {`"C1"`, `"__proto__"`}, {`"C1"`, `"C2"`}, {`"start":2`, `"start":3`},
		{`"text":"Two"`, `"text":"Changed"`}, {`"tags":["gate"]`, `"tags":[null]`},
		{`"reviews":{}`, `"reviews":{"missing":{"state":"approved","note":""}}`},
		{`"reviews":{}`, `"reviews":{"c":{"state":"approved","note":"","body":null}}`},
	} {
		if _, err := Prepare(root, bytes.ReplaceAll(data, []byte(edit[0]), []byte(edit[1]))); !errors.Is(err, ErrInvalid) {
			t.Errorf("invalid input %q: %v", edit, err)
		}
	}
	p := mustPlan(t, root, data)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := p.Save(ctx, root); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if err := p.Save(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	old := storedHead(t, root)
	changed := mustPlan(t, root, bytes.ReplaceAll(data, []byte("Lost"), []byte("Found")))
	if err := changed.Save(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	h := storedHead(t, root)
	if h.Previous == nil || h.Previous.Book.Digest != old.Current.Book.Digest {
		t.Fatal("missing rollback point")
	}
	if err := os.WriteFile(path(root, blockPath(h.Current.Book.Blocks[0])), []byte(`"tampered"`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Prepare(root, data); !errors.Is(err, ErrConflict) {
		t.Fatalf("corrupt local block accepted: %v", err)
	}
}

func TestStoreRefusesLinkedDirectories(t *testing.T) {
	root, other := t.TempDir(), t.TempDir()
	p := mustPlan(t, root, sampleWorkspace("Two", `{}`))
	if err := os.Symlink(other, filepath.Join(root, "extensions")); err != nil {
		t.Skip(err)
	}
	if err := p.Save(t.Context(), root); err == nil {
		t.Fatal("symlink followed")
	}
	if entries, _ := os.ReadDir(other); len(entries) != 0 {
		t.Fatal("wrote outside project")
	}
}

func TestBlockBoundaries(t *testing.T) {
	root := t.TempDir()
	var data strings.Builder
	for i := 0; i < 25000; i++ {
		data.WriteString(digest([]byte{byte(i), byte(i >> 8)}))
	}
	blocks := map[string][]byte{}
	r, err := pack([]byte(data.String()), true, blocks)
	if err != nil || len(r.Blocks) < 2 {
		t.Fatal("expected multiple chunks")
	}
	for name, chunk := range blocks {
		if len(chunk) > docLimit {
			t.Fatal("oversize chunk")
		}
		if err := createOnly(t.Context(), path(root, name), chunk); err != nil {
			t.Fatal(err)
		}
	}
	if b, err := restore(t.Context(), root, r); err != nil || string(b) != data.String() {
		t.Fatalf("block mismatch: %v", err)
	}
	r.Size--
	if _, err := restore(t.Context(), root, r); !errors.Is(err, ErrConflict) {
		t.Fatalf("incorrect size accepted: %v", err)
	}
}
