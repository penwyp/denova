package app

import (
	"context"
	"errors"
	"slices"
	"testing"

	platformapp "denova/internal/app/platform"
	booklore "denova/internal/book/lore"
	"denova/internal/platform"
)

func TestPlatformLibraryBatchAtomicReplays(t *testing.T) {
	storyHost, scope, _ := newPlatformStateTestHost(t)
	host := platformapp.NewResources(platformHost{storyHost.app})
	store := booklore.NewStore(storyHost.app.workspace)
	write := func(writes ...platform.LibraryWrite) (platform.LibraryBatchResult, error) {
		return host.CreateLibraryItems(context.Background(), scope.ProjectID, writes)
	}
	client := platform.LibraryWrite{Item: platform.LibraryItem{
		ID: "person", Name: "Passenger", Content: "Waiting", Type: "character", Tags: []string{"portrait"},
	}, SourceName: "Imported book", SourceID: "person-1", SourceHash: "source"}
	place := platform.LibraryWrite{Item: platform.LibraryItem{
		ID: "place", Name: "The station", Content: "Open", Type: "location", Enabled: true,
	}}
	result, err := write(client)
	if err != nil || !slices.Equal(result.Created, []string{"person"}) || len(result.Existing) != 0 {
		t.Fatalf("initial adoption: %+v %v", result, err)
	}
	original, err := store.Get("person")
	if err != nil || original.Enabled || original.Provenance == nil || original.Provenance.SourceRecordID != "person-1" || original.Type != "character" {
		t.Fatalf("invalid native record: %+v %v", original, err)
	}
	edited := client
	edited.Item.Content = "An author's local revision"
	duplicate := client
	duplicate.Item.ID, duplicate.Item.Name = "person-2", " PASSENGER "
	badCategory := client
	badCategory.Item.Type = "removed"
	for _, tc := range []struct {
		input platform.LibraryWrite
		code  string
	}{
		{edited, "DOCUMENT_CONFLICT"}, {duplicate, "DOCUMENT_CONFLICT"},
		{place, "DOCUMENT_CONFLICT"}, {badCategory, "INVALID_ARGUMENT"},
	} {
		var problem *platform.Error
		if _, err := write(place, tc.input); !errors.As(err, &problem) || problem.Code != tc.code {
			t.Fatalf("expected %s, got %v", tc.code, err)
		}
		if items, err := store.ListAll(); err != nil || len(items) != 1 || items[0].UpdatedAt != original.UpdatedAt || items[0].Content != original.Content {
			t.Fatalf("failed batch wrote partial data: %+v %v", items, err)
		}
	}
	result, err = write(client, place)
	if err != nil || !slices.Equal(result.Existing, []string{"person"}) || !slices.Equal(result.Created, []string{"place"}) {
		t.Fatalf("mixed replay: %+v %v", result, err)
	}
	result, err = write(client, place)
	if err != nil || len(result.Created) != 0 || !slices.Equal(result.Existing, []string{"person", "place"}) {
		t.Fatalf("full replay: %+v %v", result, err)
	}
	items, err := store.ListAll()
	if err != nil || len(items) != 2 || items[0].ID != "place" || items[1].UpdatedAt != original.UpdatedAt {
		t.Fatalf("unexpected native items: %+v %v", items, err)
	}
}
