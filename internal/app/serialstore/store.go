package serialstore

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"denova/internal/portablepath"
	"denova/internal/revisionfile"
)

const (
	directory   = "extensions/penwyp.serial-studio/content/documents"
	headPath    = "workspace-head.json"
	receiptPath = "native-import.json"
	indexPath   = "serial-index.json"
)

// Plan contains a read-only preflight result and the exact revisions needed to
// commit it. It owns no project paths and can also target a newly created book.
type Plan struct {
	ExistingHash string
	Kept         int
	Revision     string
	SourceHash   string
	Title        string
	Author       string
	Cards        int
	Sections     int

	before    map[string]string
	existing  *head
	book      []byte
	reviews   []byte
	documents map[string][]byte
	oldIndex  []byte
}

func path(root, name string) string {
	return filepath.Join(root, filepath.FromSlash(directory), name)
}

func read(root, name string) (revisionfile.Snapshot, error) {
	if root == "" {
		return revisionfile.Snapshot{Revision: revisionfile.MissingRevision}, nil
	}
	if err := portablepath.CheckPath(root, directory+"/"+name); err != nil {
		return revisionfile.Snapshot{}, err
	}
	file := path(root, name)
	if info, err := os.Lstat(file); err == nil && (info.Size() > docLimit || !info.Mode().IsRegular()) {
		return revisionfile.Snapshot{}, ErrConflict
	}
	return revisionfile.Read(context.Background(), file)
}

func (p *Plan) inspect(root, name string) (revisionfile.Snapshot, error) {
	state, err := read(root, name)
	if err == nil {
		p.before[name] = state.Revision
	}
	return state, err
}

// Prepare validates the entire bundle before creating any project resources.
// An empty root means a prospective new book. Local reviews override incoming
// reviews only for the same version of a card, just as in feedback.mjs.
func Prepare(storeRoot string, workspace []byte) (*Plan, error) {
	book, reviews, w, err := splitWorkspace(workspace)
	if err != nil {
		return nil, err
	}
	docs, err := authorDocs(w.Studio, *w.Plan)
	if err != nil {
		return nil, err
	}
	p := &Plan{
		SourceHash: w.SourceHash, Title: w.Title, Author: *w.Author, Cards: len(w.Cards), Sections: len(w.Sections),
		book: book, documents: docs, before: make(map[string]string),
	}
	if err := p.mergeLocal(storeRoot, w, reviews); err != nil {
		return nil, err
	}
	p.reviews, err = json.Marshal(reviews, json.Deterministic(true))
	if err != nil || len(p.book)+len(p.reviews) > workspaceLimit {
		return nil, ErrInvalid
	}
	if err := p.checkDocuments(storeRoot); err != nil {
		return nil, err
	}
	revisions, err := json.Marshal(p.before, json.Deterministic(true))
	if err != nil {
		return nil, err
	}
	p.Revision = digest(revisions)
	return p, nil
}

type currentWorkspace struct {
	head    head
	book    *workspace
	reviews fields
}

// Read the same validated, content-addressed documents for import conflict
// checks and evidence lookups. Consumers never receive a partial result.
func loadCurrent(ctx context.Context, root string, data []byte, collect func(card)) (*currentWorkspace, error) {
	var h head
	if json.Unmarshal(data, &h) != nil || h.Version != 1 || !h.Current.valid() ||
		(h.Previous != nil && !h.Previous.valid()) {
		return nil, ErrConflict
	}
	book, err := restore(ctx, root, h.Current.Book)
	if err != nil {
		return nil, err
	}
	local, err := decodeBook(ctx, book, collect)
	if errors.Is(err, ErrInvalid) {
		return nil, ErrConflict
	}
	if err != nil {
		return nil, err
	}
	overlay, err := restore(ctx, root, h.Current.Reviews)
	if err != nil {
		return nil, err
	}
	decisions, err := local.decisions(overlay)
	if err != nil {
		return nil, ErrConflict
	}
	return &currentWorkspace{head: h, book: local, reviews: decisions}, nil
}

func (p *Plan) mergeLocal(root string, incoming *workspace, reviews fields) error {
	file, err := p.inspect(root, headPath)
	if err != nil || !file.Exists {
		return err
	}
	current, err := loadCurrent(context.Background(), root, file.Content, nil)
	if err != nil {
		return err
	}
	p.existing = &current.head
	local, decisions := current.book, current.reviews
	p.ExistingHash = local.SourceHash
	if local.SourceHash != incoming.SourceHash {
		return ErrDifferentBook
	}
	for id, value := range decisions {
		if !bytes.Equal(local.byID[id], incoming.byID[id]) {
			return ErrConflict
		}
		if !sameReview(value, reviews[id]) {
			p.Kept++
		}
		reviews[id] = value
	}
	return nil
}

func (p *Plan) checkDocuments(root string) error {
	receipt, err := p.inspect(root, receiptPath)
	if err != nil {
		return err
	}
	if receipt.Exists {
		var stored struct {
			Version int `json:"version"`
			Value   struct {
				SourceHash string `json:"sourceHash"`
			} `json:"value"`
		}
		if json.Unmarshal(receipt.Content, &stored) != nil || stored.Version != 1 || !hashPattern.MatchString(stored.Value.SourceHash) {
			return ErrConflict
		}
		if stored.Value.SourceHash != p.SourceHash {
			return ErrDifferentBook
		}
	}
	for name, data := range p.documents {
		file, err := p.inspect(root, name)
		if err != nil {
			return err
		}
		if !file.Exists || bytes.Equal(file.Content, data) {
			continue
		}
		switch name {
		case indexPath:
			merged, err := mergeIndexes(file.Content, data)
			if err != nil {
				return err
			}
			if !bytes.Equal(merged, data) {
				p.Kept++
			}
			if !bytes.Equal(merged, file.Content) {
				p.oldIndex = file.Content
			}
			p.documents[name] = merged
		case "working.json", "author-plan.json":
			p.Kept++
			delete(p.documents, name)
		default:
			// Edition IDs identify immutable documents and can never be reused.
			return ErrConflict
		}
	}
	return nil
}

// Receipt records a completed native import so that the plugin can immediately
// export the current manuscript and library. No target path is serialized.
func (p *Plan) Receipt(layout string, files, characters, settings int) {
	p.documents[receiptPath], _ = json.Marshal(map[string]any{"version": 1, "value": map[string]any{
		"sourceHash": p.SourceHash, "layout": layout, "files": files, "characters": characters, "settings": settings,
	}}, json.Deterministic(true))
}

func (p *Plan) stage(blocks map[string][]byte) ([]byte, error) {
	var current snapshot
	if p.existing != nil {
		current = p.existing.Current
	}
	changed := false
	for _, part := range []struct {
		target *ref
		data   []byte
		inline bool
	}{
		{&current.Book, p.book, false}, {&current.Reviews, p.reviews, true},
	} {
		if part.target.Digest == digest(part.data) {
			continue
		}
		packed, err := pack(part.data, part.inline, blocks)
		if err != nil {
			return nil, err
		}
		*part.target = packed
		changed = true
	}
	if !changed {
		return nil, nil
	}
	next := head{Version: 1, Current: current}
	if p.existing != nil {
		next.Previous = &p.existing.Current
	}
	return json.Marshal(next)
}

func createOnly(ctx context.Context, target string, content []byte) error {
	_, err := revisionfile.ReplaceIfRevision(ctx, target, revisionfile.MissingRevision, content,
		revisionfile.Options{FileMode: 0600, DirectoryMode: 0700})
	if errors.Is(err, revisionfile.ErrRevisionConflict) {
		actual, readErr := revisionfile.Read(ctx, target)
		if readErr == nil && bytes.Equal(actual.Content, content) {
			return nil
		}
	}
	return err
}

// Save stages immutable files before changing the visible index and review
// head. Recheck every inspected document under the same locks used by the SDK.
// An interruption leaves an idempotent prefix and an intact prior book.
func (p *Plan) Save(ctx context.Context, storeRoot string) error {
	if storeRoot == "" || p == nil || p.Revision == "" {
		return ErrInvalid
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	blocks := make(map[string][]byte)
	headData, err := p.stage(blocks)
	if err != nil {
		return err
	}
	documents := maps.Clone(p.documents)
	if headData != nil {
		documents[headPath] = headData
	}
	var paths, relative []string
	for name := range p.before {
		paths = append(paths, path(storeRoot, name))
		relative = append(relative, directory+"/"+name)
	}
	for name := range blocks {
		relative = append(relative, directory+"/"+name)
	}
	if err := portablepath.CheckPaths(storeRoot, relative...); err != nil {
		return err
	}
	for name, data := range blocks {
		if err := createOnly(ctx, path(storeRoot, name), data); err != nil {
			return err
		}
	}
	if p.oldIndex != nil {
		target := "backups/serial-studio/" + digest(p.oldIndex) + ".json"
		if err := portablepath.CheckPath(storeRoot, target); err != nil {
			return err
		}
		if err := createOnly(ctx, filepath.Join(storeRoot, filepath.FromSlash(target)), p.oldIndex); err != nil {
			return err
		}
	}
	order := make([]string, 0, len(documents))
	for name := range documents {
		if strings.HasPrefix(name, "edition-") {
			order = append(order, name)
		}
	}
	slices.Sort(order)
	order = append(order, indexPath, "author-plan.json", "working.json", receiptPath, headPath)
	return revisionfile.WithFiles(ctx, paths, func(lock *revisionfile.LockedFiles) error {
		for name, want := range p.before {
			file, err := lock.Snapshot(path(storeRoot, name))
			if err != nil {
				return err
			}
			if file.Revision != want && (documents[name] == nil || !bytes.Equal(file.Content, documents[name])) {
				return revisionfile.ErrRevisionConflict
			}
		}
		for _, name := range order {
			data := documents[name]
			if data == nil {
				continue
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			target := path(storeRoot, name)
			current, err := lock.Snapshot(target)
			if err != nil {
				return err
			}
			if bytes.Equal(current.Content, data) {
				continue
			}
			if err := lock.Replace(target, data, true); err != nil {
				return err
			}
			if !current.Exists {
				if err := os.Chmod(target, 0600); err != nil {
					return err
				}
			}
		}
		return nil
	})
}
