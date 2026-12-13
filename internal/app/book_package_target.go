package app

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"denova/internal/app/bookpackage"
	platformapp "denova/internal/app/platform"
	"denova/internal/book"
	"denova/internal/book/lore"
	"denova/internal/platform"
	"denova/internal/portablepath"
	"denova/internal/project"
	"denova/internal/revisionfile"
	workspacefs "denova/internal/workspace/fs"
)

func (p *importBookPlan) describe() {
	p.Counts.Chapters = len(p.data.Files)
	p.Counts.Resources = len(p.data.Resources)
	if p.data.Structure != book.StructureChapters {
		volumes := make(map[string]bool)
		for _, f := range p.data.Files {
			volumes[strings.Split(f.Path, "/")[1]] = true
		}
		p.Counts.Volumes = len(volumes)
	}
	for _, item := range p.data.Items {
		if item.Item.Type == "character" {
			p.Counts.Characters++
		} else {
			p.Counts.Settings++
		}
	}
	for _, file := range p.data.Resources {
		if p.ReferencePath == "" || file.Path == "references/00-Overview.md" {
			p.ReferencePath = file.Path
		}
	}
}

func (p *importBookPlan) conflict(kind, name string, n int) {
	p.Counts.Conflicts += n
	if len(p.Conflicts) < 20 {
		p.Conflicts = append(p.Conflicts, BookPackageConflict{Kind: kind, Name: name})
	}
	p.MoreConflicts = p.Counts.Conflicts - len(p.Conflicts)
}

// Prefer a stable Studio source digest to a display name. Adopting a same-name
// book without a digest always requires an explicit decision. A different
// source or a tree that cannot be aligned must go to a separate book.
func (a *App) checkBookTarget(ctx context.Context, target project.Layout, p *importBookPlan) string {
	if code := p.compareResources(ctx, target); code != "" {
		return code
	}
	resources := platformapp.NewResources(platformHost{a})
	tree, err := resources.ReadProjectManuscript(ctx, p.ProjectID)
	if err != nil || tree.Structure != string(p.data.Structure) {
		return "STRUCTURE_MISMATCH"
	}
	if p.studio.ExistingHash == "" {
		p.conflict("book", p.Title, 1)
	}
	if err := p.checkMetadata(ctx, target); err != nil {
		return "BOOK_MISMATCH"
	}
	fs, err := workspaceFSService(target.ContentRoot, target.StoreRoot)
	if err != nil {
		return "STRUCTURE_MISMATCH"
	}
	projected := make(map[string]bool, len(p.data.Files))
	for _, file := range p.data.Files {
		projected[file.Path] = true
	}
	extra := false
	for _, path := range tree.Paths {
		p.revisions = append(p.revisions, path)
		if !projected[path] {
			extra = true
		}
	}
	if err := p.compareFiles(fs, target.ContentRoot, p.data.Files, "chapter"); err != nil {
		return "STRUCTURE_MISMATCH"
	}
	if extra && len(p.files) > 0 {
		// A missing chapter next to an unknown local chapter could be a rename.
		// Never duplicate the manuscript by guessing its former identity.
		return "STRUCTURE_MISMATCH"
	}
	if err := p.compareFiles(fs, target.ContentRoot, p.data.Resources, "reference"); err != nil {
		return "STUDIO_CONFLICT"
	}
	cats, err := resources.LibraryCategories(ctx, p.ProjectID)
	if err != nil {
		return "STUDIO_CONFLICT"
	}
	available := make(map[string]bool)
	for _, cat := range cats {
		available[cat.ID] = true
	}
	catalog, err := resources.LibraryItems(ctx, p.ProjectID)
	if err != nil {
		return "STUDIO_CONFLICT"
	}
	byID := make(map[string]platform.LibraryItem, len(catalog))
	byName := make(map[string]platform.LibraryItem, len(catalog))
	for _, item := range catalog {
		byID[item.ID], byName[lore.NameKey(item.Name)] = item, item
		p.revisions = append(p.revisions, item.ID, item.UpdatedAt)
	}
	for _, write := range p.data.Items {
		entry := write.Item
		local, ok := byID[entry.ID]
		if !ok {
			local, ok = byName[lore.NameKey(entry.Name)]
		}
		if !ok {
			if !available[entry.Type] {
				return "STUDIO_CONFLICT"
			}
			p.items = append(p.items, write)
			continue
		}
		if !sameBookEntry(local, entry) {
			p.conflict(entry.Type, entry.Name, 1)
			// A kept local entry may have a different ID or title. The completion
			// links must lead to the content that the user actually kept.
			for i, link := range p.Highlights {
				if link.ID == entry.ID {
					p.Highlights[i] = bookpackage.Highlight{ID: local.ID, Kind: local.Type, Name: local.Name, Summary: local.BriefDescription}
				}
			}
		}
	}
	return ""
}

func sameBookEntry(local, incoming platform.LibraryItem) bool {
	return local.ID == incoming.ID && local.Type == incoming.Type && local.Name == incoming.Name &&
		local.Content == strings.TrimSpace(incoming.Content) && local.Enabled == incoming.Enabled &&
		slices.Equal(local.Tags, incoming.Tags) && slices.Equal(local.Keywords, incoming.Keywords) &&
		(incoming.BriefDescription == "" || local.BriefDescription == strings.TrimSpace(incoming.BriefDescription))
}

func (p *importBookPlan) compareFiles(fs *workspacefs.Service, root string, files []bookpackage.File, kind string) error {
	for _, file := range files {
		if err := portablepath.CheckPath(root, file.Path); err != nil {
			return err
		}
		current, revision, err := fs.ReadFile(file.Path)
		var fileErr *workspacefs.Error
		switch {
		case errors.As(err, &fileErr) && fileErr.Code == workspacefs.ErrorCodeNotFound:
			p.files = append(p.files, file)
			revision = revisionfile.MissingRevision
		case err != nil:
			return err
		case current != file.Content && kind == "reference" && p.Resources.Action == "upgrade" && p.baseline[file.Path] == revision:
			p.updates = append(p.updates, referenceUpdate{file: file, previous: current, revision: revision})
			p.conflict("referenceUpdate", file.Path, 1)
		case current != file.Content:
			p.protected[file.Path] = true
			p.conflict(kind, file.Path, 1)
		}
		p.revisions = append(p.revisions, file.Path, revision)
	}
	return nil
}

// Fill missing metadata for books created by the legacy plugin workflow.
// Keep every populated local value, and preserve any fields unknown to us.
func (p *importBookPlan) checkMetadata(ctx context.Context, target project.Layout) error {
	if err := portablepath.CheckPath(target.StoreRoot, "meta.json"); err != nil {
		return err
	}
	state, err := revisionfile.Read(ctx, filepath.Join(target.StoreRoot, "meta.json"))
	if err != nil {
		return err
	}
	p.metaRevision = state.Revision
	p.revisions = append(p.revisions, state.Revision)
	var old book.BookMeta
	if state.Exists {
		if err := json.Unmarshal(state.Content, &old); err != nil {
			return err
		}
	}
	updated := old
	if old.Title == "" {
		updated.Title = p.Title
	}
	if old.Author == "" {
		updated.Author = p.Author
	} else if p.Author != "" && old.Author != p.Author {
		p.conflict("metadata", "author", 1)
		p.Author = old.Author
	}
	if old.Description == "" {
		updated.Description = p.Description
	} else if p.Description != "" && old.Description != p.Description {
		p.conflict("metadata", "description", 1)
		p.Description = old.Description
	}
	if old != updated {
		p.meta = &updated
	}
	return nil
}

func (p *importBookPlan) fillMetadata(ctx context.Context, target project.Layout) error {
	if err := portablepath.CheckPath(target.StoreRoot, "meta.json"); err != nil {
		return err
	}
	file := filepath.Join(target.StoreRoot, "meta.json")
	before, err := revisionfile.Read(ctx, file)
	if err != nil {
		return err
	}
	if before.Revision != p.metaRevision {
		return revisionfile.ErrRevisionConflict
	}
	fields := make(map[string]any)
	if before.Exists {
		if err := json.Unmarshal(before.Content, &fields); err != nil {
			return err
		}
		if fields == nil {
			return revisionfile.ErrRevisionConflict
		}
	}
	fields["title"], fields["author"], fields["description"] = p.meta.Title, p.meta.Author, p.meta.Description
	fields["updated_at"] = time.Now().Format(time.RFC3339)
	if p.meta.CreatedAt == "" {
		fields["created_at"] = fields["updated_at"]
	}
	raw, err := json.MarshalIndent(fields, "", "  ")
	if err != nil {
		return err
	}
	_, err = revisionfile.ReplaceIfRevision(ctx, file, p.metaRevision, raw, revisionfile.Options{FileMode: 0600, DirectoryMode: 0700})
	return err
}
