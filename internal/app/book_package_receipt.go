package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"

	"denova/internal/app/bookpackage"
	"denova/internal/portablepath"
	"denova/internal/project"
	"denova/internal/revisionfile"
	workspacefs "denova/internal/workspace/fs"
	"github.com/Masterminds/semver/v3"
)

const bookReceipt = "book-import.json"

type BookResourceVersion struct {
	Version   string `json:"version"`
	Installed string `json:"installed"`
	Action    string `json:"action"`
}

// The last import is project-owned. A baseline records only files managed by
// this importer. It must never turn a user's retained text into an update target.
type bookImportReceipt struct {
	SourceHash   string            `json:"sourceHash"`
	ResourceHash string            `json:"resourceHash"`
	Summary      BookPackageResult `json:"summary"`
	References   map[string]string `json:"references"`
}

func loadBookReceipt(ctx context.Context, layout project.Layout) (*bookImportReceipt, string, error) {
	if err := portablepath.CheckPath(layout.StoreRoot, bookReceipt); err != nil {
		return nil, "", err
	}
	state, err := revisionfile.Read(ctx, filepath.Join(layout.StoreRoot, bookReceipt))
	if err != nil || !state.Exists {
		return nil, state.Revision, err
	}
	var stored bookImportReceipt
	if json.Unmarshal(state.Content, &stored) != nil || stored.Summary.ProjectID != layout.ProjectID || stored.Summary.Status != "done" {
		return nil, "", errors.New("invalid book import receipt")
	}
	return &stored, state.Revision, nil
}

// BookImportReceipt supplies the last completed import overview after relaunch.
// Resolve the native path only when presenting the result to the local host.
func (a *App) BookImportReceipt(ctx context.Context, projectID string) (*BookPackageResult, error) {
	lease, err := a.AcquireProjectOperation(ctx, projectID)
	if err != nil {
		return nil, err
	}
	defer lease.Release()
	record, _, err := loadBookReceipt(lease.Context(), lease.Layout())
	if err != nil || record == nil {
		return nil, err
	}
	record.Summary.Workspace = lease.Layout().ContentRoot
	return &record.Summary, nil
}

func (p *importBookPlan) compareResources(ctx context.Context, layout project.Layout) string {
	previous, revision, err := loadBookReceipt(ctx, layout)
	if err != nil {
		return "STUDIO_CONFLICT"
	}
	p.receiptRevision = revision
	p.revisions = append(p.revisions, revision)
	if previous == nil {
		return ""
	}
	if previous.SourceHash != p.data.SourceHash {
		return "BOOK_MISMATCH"
	}
	p.baseline = previous.References
	p.Resources.Installed = previous.Summary.Resources.Version
	old, err := semver.StrictNewVersion(p.Resources.Installed)
	if err != nil {
		return "STUDIO_CONFLICT"
	}
	next, err := semver.StrictNewVersion(p.Resources.Version)
	if err != nil {
		return "STUDIO_CONFLICT"
	}
	switch {
	case next.LessThan(old):
		p.Resources.Action = "older"
		return "BOOK_MISMATCH"
	case next.GreaterThan(old):
		p.Resources.Action = "upgrade"
	case p.data.ResourceHash == previous.ResourceHash:
		p.Resources.Action = "reuse"
	default:
		p.Resources.Action = "merge"
		p.conflict("resourceVersion", p.Resources.Version, 1)
	}
	return ""
}

func (p *importBookPlan) saveReceipt(ctx context.Context, target project.Layout) error {
	if err := portablepath.CheckPath(target.StoreRoot, bookReceipt); err != nil {
		return err
	}
	summary := p.problem("done", "")
	summary.PlanID, summary.Workspace = "", ""
	record := bookImportReceipt{SourceHash: p.data.SourceHash, ResourceHash: p.data.ResourceHash, Summary: summary, References: map[string]string{}}
	for _, f := range p.data.Resources {
		if !p.protected[f.Path] {
			record.References[f.Path] = workspacefs.Revision([]byte(f.Content))
		}
	}
	body, err := json.Marshal(record)
	if err != nil {
		return err
	}
	file := filepath.Join(target.StoreRoot, bookReceipt)
	_, err = revisionfile.ReplaceIfRevision(ctx, file, p.receiptRevision, body, revisionfile.Options{FileMode: 0600, DirectoryMode: 0700})
	return err
}

type referenceUpdate struct {
	file     bookpackage.File
	previous string
	revision string
}

// Only a previously imported, byte-for-byte untouched reference may advance.
// The user or agent must explicitly accept this plan. Keep a private copy of
// the previous file and use the editor's revision guard at the final write.
func (u referenceUpdate) apply(ctx context.Context, target project.Layout, fs *workspacefs.Service) error {
	backup := "backups/book-import/" + strings.TrimPrefix(u.revision, "sha256:") + ".txt"
	if err := portablepath.CheckPath(target.StoreRoot, backup); err != nil {
		return err
	}
	file := filepath.Join(target.StoreRoot, filepath.FromSlash(backup))
	_, err := revisionfile.ReplaceIfRevision(ctx, file, revisionfile.MissingRevision, []byte(u.previous), revisionfile.Options{FileMode: 0600, DirectoryMode: 0700})
	if errors.Is(err, revisionfile.ErrRevisionConflict) {
		old, readErr := revisionfile.Read(ctx, file)
		if readErr == nil && bytes.Equal(old.Content, []byte(u.previous)) {
			err = nil
		}
	}
	if err != nil {
		return err
	}
	_, err = fs.SaveFile(ctx, u.file.Path, u.file.Content, u.revision)
	return err
}
