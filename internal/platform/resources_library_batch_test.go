package platform

import (
	"context"
	"encoding/json"
	"reflect"
	"strconv"
	"testing"
)

type libraryBatchHost struct {
	*resourceTestHost
}

func (h *libraryBatchHost) CreateLibraryItems(ctx context.Context, project string, writes []LibraryWrite) (LibraryBatchResult, error) {
	h.calls.Add(1)
	if project == h.project && len(writes) == 100 {
		result := LibraryBatchResult{Existing: []string{}}
		for _, write := range writes {
			result.Created = append(result.Created, write.Item.ID)
		}
		return result, ctx.Err()
	}
	if project != h.project || len(writes) != 2 || writes[0].SourceID != "source" || writes[1].Item.Content != "private note" {
		return LibraryBatchResult{}, failure("INVALID_ARGUMENT", "Unexpected batch or Project")
	}
	return LibraryBatchResult{Created: []string{writes[0].Item.ID}, Existing: []string{writes[1].Item.ID}}, ctx.Err()
}

func TestLibraryBatchScopeShapeAndBounds(t *testing.T) {
	m, project := testManager(t)
	host := &libraryBatchHost{&resourceTestHost{project: project, profile: "test-image"}}
	m.ConfigureResources(host)
	_, opened := openResourceGame(t, m, project, testResourceGame(t, m, project))
	send := func(connection Connection, items any) (int, []byte) {
		return testRequest(t, connection, "POST", "/library/items/batch", "", map[string]any{"items": items})
	}
	first := LibraryWrite{Item: LibraryItem{ID: "new", Name: "Student", Type: "character", Content: "test profile"}, SourceID: "source"}
	second := LibraryWrite{Item: LibraryItem{ID: "old", Name: "Island", Type: "location", Content: "private note"}}
	valid := []LibraryWrite{first, second}
	status, data := send(opened.Connection, valid)
	var result map[string][]string
	if err := json.Unmarshal(data, &result); err != nil || status != 200 || !reflect.DeepEqual(result, map[string][]string{"created": {"new"}, "existing": {"old"}}) {
		t.Fatalf("expected an ID-only receipt: %d %s %v", status, data, err)
	}
	large := make([]LibraryWrite, 101)
	for i := range large {
		large[i] = first
		large[i].Item.ID += strconv.Itoa(i)
		large[i].Item.Name += strconv.Itoa(i)
	}
	if status, data := send(opened.Connection, large[:100]); status != 200 {
		t.Fatalf("full batch: %d %s", status, data)
	}
	for _, items := range []any{
		[]LibraryWrite{}, large,
		[]any{first, map[string]any{"item": second.Item, "baseRevision": ""}},
		[]any{first, map[string]any{"item": map[string]any{"id": "x", "name": "y", "content": "z", "image": nil}}},
		[]any{first, map[string]any{"item": map[string]any{"id": "../x", "name": "y", "content": "z"}}},
		[]any{first, map[string]any{"item": second.Item, "projectId": "another"}},
	} {
		if status, data := send(opened.Connection, items); status != 400 {
			t.Fatalf("invalid input should fail before host call: %d %s", status, data)
		}
	}
	ungranted := testInstall(t, m, testCandidate(t, m, project, "static", "test.no-library", Game))
	_, denied := openResourceGame(t, m, project, ungranted)
	if status, _ := send(denied.Connection, valid); status != 403 || host.calls.Load() != 2 {
		t.Fatalf("missing permission: status=%d calls=%d", status, host.calls.Load())
	}
}
