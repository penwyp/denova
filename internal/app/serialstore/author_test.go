package serialstore

import (
	"bytes"
	jsonv2 "encoding/json/v2"
	"maps"
	"strings"
	"testing"
)

func authorText(t *testing.T, obj any) string {
	t.Helper()
	data, err := jsonv2.Marshal(obj, jsonv2.Deterministic(true))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func authorSnapshot(t *testing.T, draft, plan, index any, editions ...string) map[string]any {
	t.Helper()
	return map[string]any{
		"format": "serial-studio/author", "version": 1,
		"working": draft, "plan": plan, "index": index, "editions": editions,
		"digest": digest([]byte(authorText(t, []any{draft, plan, index}))),
	}
}

func TestAuthorPlanCompatibility(t *testing.T) {
	// JSON.stringify keeps the line separators literal and leaves the
	// final backslash-u sequence escaped. The expected hash is from Node.
	text := "<α>&\u2028\u2029\\u2028"
	plan := "{\"version\":1,\"value\":{\"text\":\"<α>&\u2028\u2029\\\\u2028\"}}"
	snapshot := authorSnapshot(t, nil, plan, nil)
	snapshot["digest"] = "ad7ef3df6207e78f24a98a6cfb2905a80c8ad38a89f805ce1751b216a16c886a"
	for _, raw := range [][]byte{nil, []byte("null"), []byte(authorText(t, snapshot))} {
		docs, err := authorDocs(raw, text)
		if err != nil || len(docs) != 1 || string(docs["author-plan.json"]) != plan {
			t.Fatalf("author plan mismatch: %s, %v", docs["author-plan.json"], err)
		}
	}
	if _, err := authorDocs(nil, strings.Repeat("x", docLimit)); err != ErrInvalid {
		t.Fatalf("oversize plan: %v", err)
	}
}

const (
	firstEdition = "3441cafc-a694-4b3b-bfaf-d575b33215a2"
	otherEdition = "60412297-e4f5-4150-acc9-aae6834a150d"
)

func authorEntry(t *testing.T, id, branch string, parent any, body string) (map[string]any, string) {
	t.Helper()
	entry := map[string]any{"chapter": "a", "title": "The Gate", "branch": branch, "parentId": parent,
		"createdAt": "2026-09-13T11:01:02.123Z", "id": id}
	edition := maps.Clone(entry)
	edition["body"] = body
	edition["note"] = "Review."
	edition["facts"] = []any{map[string]string{"kind": "fact", "quote": "key", "text": "Found."}}
	document := authorText(t, map[string]any{"format": 1, "edition": edition})
	entry["publishedAt"] = nil
	entry["digest"] = digest([]byte(document))
	entry["sha256"] = digest([]byte(body))
	return entry, document
}

func authorIndex(t *testing.T, entries ...map[string]any) string {
	t.Helper()
	return authorText(t, map[string]any{"format": 1, "entries": entries})
}

func TestAuthorSnapshotAndDraftEvidence(t *testing.T) {
	first, doc1 := authorEntry(t, firstEdition, "main", nil, "The key.")
	second, doc2 := authorEntry(t, otherEdition, "fork", firstEdition, "A key.")
	first["publishedAt"] = "2026-09-14T11:01:02.123Z"
	index := authorIndex(t, first, second)
	draft := `{"version":1,"value":{"chapterId":"b","candidate":null,"manual":true,"variants":[{"mode":"continue","text":"A","partial":false}],"values":{"title":"","body":"","tail":"","goal":"","rules":"","stop":"","pov":"","words":"10","mode":"review","result":""},"link":{"note":"","branch":"fork","parentId":"` + otherEdition + `","facts":[{"kind":"secret","quote":"","text":"","who":""}]}}}`
	snapshot := authorSnapshot(t, draft, nil, index, doc1, doc2)
	docs, err := authorDocs([]byte(authorText(t, snapshot)), "")
	if err != nil || len(docs) != 4 || string(docs["working.json"]) != draft ||
		string(docs["serial-index.json"]) != index || string(docs["edition-"+otherEdition+".json"]) != doc2 ||
		string(docs["edition-"+firstEdition+".json"]) != doc1 {
		t.Fatalf("restore failed: %v", err)
	}
	tampered := maps.Clone(snapshot)
	tampered["working"] = draft + " "
	unknown := maps.Clone(snapshot)
	unknown["../x"] = "x"
	ambiguous, duplicate := authorEntry(t, firstEdition, "main", nil, "key key")
	for i, input := range []map[string]any{
		tampered, unknown,
		authorSnapshot(t, draft, nil, index, doc1),
		authorSnapshot(t, draft, nil, index, doc1, doc2+" "),
		authorSnapshot(t, draft, nil, strings.ReplaceAll(index, firstEdition, "../bad"), doc1, doc2),
		authorSnapshot(t, draft, nil, authorIndex(t, second, first), doc2, doc1),
		authorSnapshot(t, draft, nil, authorIndex(t, first), doc1),
		authorSnapshot(t, strings.Replace(draft, "false", "null", 1), nil, index, doc1, doc2),
		authorSnapshot(t, nil, nil, authorIndex(t, ambiguous), duplicate),
		authorSnapshot(t, nil, `{"version":1,"value":{"text":null}}`, nil),
	} {
		if _, err := authorDocs([]byte(authorText(t, input)), ""); err != ErrInvalid {
			t.Errorf("bad snapshot %d: got %v", i, err)
		}
	}
}

func TestMergeAuthorIndexes(t *testing.T) {
	first, _ := authorEntry(t, firstEdition, "main", nil, "The key.")
	second, _ := authorEntry(t, otherEdition, "fork", firstEdition, "A key.")
	published := maps.Clone(first)
	published["publishedAt"] = "2026-09-14T11:01:02.123Z"
	local := []byte(authorIndex(t, published) + "\n")
	same, err := mergeIndexes(local, []byte(authorIndex(t, first)))
	if err != nil || !bytes.Equal(local, same) {
		t.Fatalf("changed local publication or encoding on replay: %v", err)
	}
	combined, err := mergeIndexes(local, []byte(authorIndex(t, first, second)))
	if err != nil || string(combined) != authorIndex(t, published, second) {
		t.Fatalf("merge failed: %v", err)
	}
	changed := maps.Clone(first)
	changed["digest"] = digest([]byte("different"))
	for i, invalid := range []string{authorIndex(t, second), authorIndex(t, first, first), authorIndex(t, changed), "{}"} {
		if _, err := mergeIndexes(local, []byte(invalid)); err != ErrConflict {
			t.Errorf("index conflict %d: %v", i, err)
		}
	}
}
