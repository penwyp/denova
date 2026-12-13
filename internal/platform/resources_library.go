package platform

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"unicode"
)

// LibraryWrite is an explicit user-authored or user-adopted library mutation.
// An empty baseRevision creates the supplied stable ID. Updating an existing
// item requires the exact last-read revision; image bindings are preserved.
type LibraryWrite struct {
	Item         LibraryItem `json:"item"`
	BaseRevision string      `json:"baseRevision,omitempty"`
	SourceName   string      `json:"sourceName,omitempty"`
	SourceID     string      `json:"sourceId,omitempty"`
	SourceHash   string      `json:"sourceHash,omitempty"`
}

// LibraryWriter is optional so read-only resource hosts remain read-only.
// Implementations must reuse the native library service, preserve its naming
// and revision semantics, and back up any replaced user content.
type LibraryWriter interface {
	WriteLibraryItem(context.Context, string, LibraryWrite) (LibraryItem, error)
}

// LibraryBatchWriter adopts one create-only batch in a single native mutation.
// The caller may have only library.write, so only submitted IDs may be returned.
type LibraryBatchWriter interface {
	CreateLibraryItems(context.Context, string, []LibraryWrite) (LibraryBatchResult, error)
}

type LibraryBatchResult struct {
	Created  []string `json:"created"`
	Existing []string `json:"existing"`
}

// Restrict batch inputs to fields that belong to newly adopted records. The
// strict decoder rejects baseRevision and image, including explicit nulls.
type libraryCreateBatch struct {
	Items []struct {
		Item struct {
			ID               string   `json:"id"`
			Type             string   `json:"type,omitempty"`
			Name             string   `json:"name"`
			Enabled          bool     `json:"enabled"`
			Tags             []string `json:"tags,omitempty"`
			BriefDescription string   `json:"briefDescription,omitempty"`
			UpdatedAt        string   `json:"updatedAt,omitempty"`
			Keywords         []string `json:"keywords,omitempty"`
			Content          string   `json:"content"`
		} `json:"item"`
		SourceName string `json:"sourceName,omitempty"`
		SourceID   string `json:"sourceId,omitempty"`
		SourceHash string `json:"sourceHash,omitempty"`
	} `json:"items" jsonschema:"minItems=1,maxItems=100"`
}

// LibraryCategory exposes a project-owned category ID and its display name.
// Extensions discover these before writing instead of assuming a fixed enum.
type LibraryCategory struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func (s *ResourceService) serveLibraryWrite(w http.ResponseWriter, request *http.Request, caller *activation, route string) {
	if request.Method == http.MethodPost && route == "/library/items/batch" {
		s.serveLibraryBatch(w, request, caller)
		return
	}
	if request.Method != http.MethodPost || route != "/library/items" {
		writeError(w, failure("NOT_FOUND", "Unknown library mutation route"))
		return
	}
	host, ok := s.host.(LibraryWriter)
	if !ok {
		writeError(w, failure("UNSUPPORTED", "Library writing is unavailable"))
		return
	}
	var input LibraryWrite
	if err := readRequest(request, &input); err != nil {
		writeError(w, err)
		return
	}
	if err := validateLibraryWrite(input); err != nil {
		writeError(w, err)
		return
	}
	item, err := host.WriteLibraryItem(request.Context(), caller.context.Scope.ProjectID, input)
	if err != nil {
		writeError(w, err)
		return
	}
	slog.Info("platform_library_item_saved", "package", caller.release.Manifest.ID, "project", caller.context.Scope.ProjectID, "item", item.ID)
	writeResponse(w, http.StatusOK, item)
}

func validateLibraryWrite(input LibraryWrite) error {
	item := input.Item
	if item.ID == "" || len(item.ID) > 200 || strings.ContainsFunc(item.ID, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) && r != '-' && r != '_' }) || strings.TrimSpace(item.Name) == "" || strings.TrimSpace(item.Content) == "" || len(item.Content) > MaxLibraryItemBytes {
		return failure("INVALID_ARGUMENT", "Library writing requires a stable ID, name and bounded content")
	}
	if item.Image != nil {
		return failure("INVALID_ARGUMENT", "Library image adoption uses the native image workflow")
	}
	return nil
}

func (s *ResourceService) serveLibraryBatch(w http.ResponseWriter, request *http.Request, caller *activation) {
	host, ok := s.host.(LibraryBatchWriter)
	if !ok {
		writeError(w, failure("UNSUPPORTED", "Batch library writing is unavailable"))
		return
	}
	var input libraryCreateBatch
	if err := readRequest(request, &input); err != nil {
		writeError(w, err)
		return
	}
	if len(input.Items) < 1 || len(input.Items) > 100 {
		writeError(w, failure("INVALID_ARGUMENT", "Library batches require 1 to 100 items"))
		return
	}
	writes := make([]LibraryWrite, len(input.Items))
	for i, entry := range input.Items {
		item := entry.Item
		writes[i] = LibraryWrite{
			Item: LibraryItem{ID: item.ID, Type: item.Type, Name: item.Name, Enabled: item.Enabled,
				Tags: item.Tags, BriefDescription: item.BriefDescription, Keywords: item.Keywords, Content: item.Content},
			SourceName: entry.SourceName, SourceID: entry.SourceID, SourceHash: entry.SourceHash,
		}
		if err := validateLibraryWrite(writes[i]); err != nil {
			writeError(w, err)
			return
		}
	}
	result, err := host.CreateLibraryItems(request.Context(), caller.context.Scope.ProjectID, writes)
	if err != nil {
		writeError(w, err)
		return
	}
	slog.Info("platform_library_batch_created", "package", caller.release.Manifest.ID, "project", caller.context.Scope.ProjectID, "created", len(result.Created), "existing", len(result.Existing))
	writeResponse(w, http.StatusOK, result)
}
