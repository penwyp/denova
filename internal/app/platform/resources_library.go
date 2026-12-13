package platform

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	booklore "denova/internal/book/lore"
	"denova/internal/platform"
	"denova/internal/portablepath"
	"denova/internal/revisionfile"
)

func (host Resources) LibraryCategories(ctx context.Context, projectID string) ([]platform.LibraryCategory, error) {
	result := []platform.LibraryCategory{}
	_, err := host.host.WithLoreStore(ctx, projectID, func(store *booklore.Store) error {
		categories, err := store.Categories()
		if err != nil {
			return err
		}
		for _, category := range categories {
			result = append(result, platform.LibraryCategory{ID: category.ID, Name: category.DisplayName()})
		}
		return nil
	})
	return result, err
}

func (host Resources) WriteLibraryItem(ctx context.Context, projectID string, input platform.LibraryWrite) (platform.LibraryItem, error) {
	var result platform.LibraryItem
	operation, err := host.host.AcquireProject(ctx, projectID)
	if err != nil {
		return result, err
	}
	defer operation.Release()
	_, err = host.host.WithLoreStore(operation.Context(), projectID, func(store *booklore.Store) error {
		old, readErr := store.Get(input.Item.ID)
		exists := readErr == nil
		if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
			return readErr
		}
		mutation := libraryMutation(input, old)
		if exists && sameLibraryItem(old, mutation) {
			result = publicLibraryItem(old)
			return nil
		}
		if exists && (input.BaseRevision == "" || input.BaseRevision != old.UpdatedAt) || !exists && input.BaseRevision != "" {
			return &platform.Error{Code: "DOCUMENT_CONFLICT", MessageKey: "platform.errors.DOCUMENT_CONFLICT", Diagnostic: "Library item changed since it was read"}
		}
		var saved booklore.Item
		var saveErr error
		if exists {
			data, err := json.MarshalIndent(old, "", "  ")
			if err != nil {
				return err
			}
			name := revisionfile.Revision(data)[7:] + ".json"
			backup := filepath.Join(operation.Layout().StoreRoot, "backups", "extension-library", name)
			if _, err := revisionfile.ReplaceIfRevision(operation.Context(), backup, revisionfile.MissingRevision, data, revisionfile.Options{FileMode: 0600, DirectoryMode: 0700}); err != nil && !errors.Is(err, revisionfile.ErrRevisionConflict) {
				return err
			}
			mutation.Importance, mutation.LoadMode = old.Importance, old.LoadMode
			saved, saveErr = store.Update(mutation.ID, mutation)
		} else {
			saved, saveErr = store.Create(mutation)
		}
		if errors.Is(saveErr, booklore.ErrRevisionConflict) {
			return &platform.Error{Code: "DOCUMENT_CONFLICT", MessageKey: "platform.errors.DOCUMENT_CONFLICT", Diagnostic: "Library item changed during save"}
		}
		if saveErr != nil {
			return saveErr
		}
		result = publicLibraryItem(saved)
		return nil
	})
	return result, err
}

func libraryMutation(input platform.LibraryWrite, old booklore.Item) booklore.ItemInput {
	item := input.Item
	mutation := booklore.ItemInput{
		ID: item.ID, Type: strings.TrimSpace(item.Type), Name: strings.TrimSpace(item.Name), Enabled: &item.Enabled,
		Tags: item.Tags, BriefDescription: strings.TrimSpace(item.BriefDescription), Keywords: item.Keywords,
		Content: strings.TrimSpace(item.Content), BaseRevision: input.BaseRevision,
	}
	if old.ID == "" {
		mutation.Provenance = &booklore.Provenance{Kind: "extension", SourceName: input.SourceName, SourceRecordID: input.SourceID, SourceHash: input.SourceHash}
	} else if mutation.Type == "" {
		mutation.Type = old.Type
	}
	return mutation
}

func sameLibraryItem(old booklore.Item, input booklore.ItemInput) bool {
	return old.Name == input.Name && old.Type == input.Type && old.Content == input.Content &&
		(input.BriefDescription == "" || old.BriefDescription == input.BriefDescription) &&
		slices.Equal(old.Tags, input.Tags) && slices.Equal(old.Keywords, input.Keywords) && old.Enabled == *input.Enabled
}

// CreateLibraryItems holds the native mutation lock through replay checks and
// creation. No entry can upgrade a create to an update of an author's changes.
func (host Resources) CreateLibraryItems(ctx context.Context, projectID string, writes []platform.LibraryWrite) (platform.LibraryBatchResult, error) {
	result := platform.LibraryBatchResult{Created: []string{}, Existing: []string{}}
	_, err := host.host.WithLoreStore(ctx, projectID, func(store *booklore.Store) error {
		_, err := store.ApplyPreparedOperations("Import library items", func(collection booklore.Collection) ([]booklore.Operation, error) {
			byID := make(map[string]booklore.Item, len(collection.Items))
			names := make(map[string]bool, len(collection.Items))
			for _, item := range collection.Items {
				byID[item.ID] = item
				names[booklore.NameKey(item.Name)] = true
			}
			seen := make(map[string]bool, len(writes))
			ops := make([]booklore.Operation, 0, len(writes))
			for _, input := range writes {
				old, exists := byID[input.Item.ID]
				item := libraryMutation(input, old)
				if input.BaseRevision != "" || input.Item.Image != nil || item.ID == "" || item.Name == "" || item.Content == "" ||
					strings.Contains(item.Name, "[[") || strings.Contains(item.Name, "]]") ||
					(item.Type != "" && !booklore.HasCategory(collection.Categories, item.Type)) {
					return nil, &platform.Error{Code: "INVALID_ARGUMENT", MessageKey: "platform.errors.INVALID_ARGUMENT", Diagnostic: "Invalid create-only library entry"}
				}
				name := booklore.NameKey(item.Name)
				if seen[item.ID] || exists && !sameLibraryItem(old, item) || !exists && names[name] {
					return nil, &platform.Error{Code: "DOCUMENT_CONFLICT", MessageKey: "platform.errors.DOCUMENT_CONFLICT", Diagnostic: "Library ID or name conflicts with an existing entry"}
				}
				seen[item.ID] = true
				if exists {
					result.Existing = append(result.Existing, item.ID)
					continue
				}
				names[name] = true
				result.Created = append(result.Created, item.ID)
				ops = append(ops, booklore.Operation{Op: "create", Item: item})
			}
			return ops, ctx.Err()
		})
		return err
	})
	if err != nil {
		return platform.LibraryBatchResult{}, err
	}
	return result, nil
}

func publicLibraryItem(item booklore.Item) platform.LibraryItem {
	result := platform.LibraryItem{ID: item.ID, Type: item.Type, Name: item.Name, Enabled: item.Enabled, Tags: item.Tags, BriefDescription: item.BriefDescription, Keywords: item.Keywords, Content: item.Content, UpdatedAt: item.UpdatedAt}
	if item.Image != nil && strings.HasPrefix(item.Image.ImagePath, "assets/") && portablepath.Validate(item.Image.ImagePath) == nil {
		result.Image = &platform.AssetRef{Kind: "project", Path: item.Image.ImagePath}
	}
	return result
}
