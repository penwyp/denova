package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"

	"denova/internal/app/bookpackage"
	platformapp "denova/internal/app/platform"
	"denova/internal/app/serialstore"
	appsettings "denova/internal/app/settings"
	"denova/internal/book"
	"denova/internal/platform"
	"denova/internal/portablepath"
	"denova/internal/project"
	"denova/internal/revisionfile"
	workspacefs "denova/internal/workspace/fs"
)

// BookPackageRequest selects a dry-run or commits the exact reviewed input.
// Title optionally changes the target. Merge never replaces existing prose.
type BookPackageRequest struct{ Action, Title, Policy, PlanID string }

type BookPackageCounts struct {
	Update     int `json:"update"`
	Volumes    int `json:"volumes"`
	Chapters   int `json:"chapters"`
	Characters int `json:"characters"`
	Settings   int `json:"settings"`
	Cards      int `json:"cards"`
	Resources  int `json:"resources"`
	Add        int `json:"add"`
	Keep       int `json:"keep"`
	Conflicts  int `json:"conflicts"`
}
type BookPackageConflict struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
}

// A preview is deliberately bounded. No manuscript, credentials, draft or
// absolute project path is needed for the agent's conflict decision.
type BookPackageResult struct {
	Resources     BookResourceVersion       `json:"resources"`
	Status        string                    `json:"status"`
	Code          string                    `json:"code"`
	PlanID        string                    `json:"planId"`
	Title         string                    `json:"title"`
	Author        string                    `json:"author"`
	Description   string                    `json:"description"`
	ProjectID     string                    `json:"projectId"`
	Workspace     string                    `json:"workspace,omitempty"`
	ReferencePath string                    `json:"referencePath,omitempty"`
	Action        string                    `json:"action"`
	Plugin        platform.SerialStudioPlan `json:"plugin"`
	Counts        BookPackageCounts         `json:"counts"`
	Conflicts     []BookPackageConflict     `json:"conflicts"`
	MoreConflicts int                       `json:"moreConflicts"`
	Highlights    []bookpackage.Highlight   `json:"highlights"`
}

type importBookPlan struct {
	receiptRevision string
	baseline        map[string]string
	protected       map[string]bool
	updates         []referenceUpdate
	BookPackageResult
	data         *bookpackage.Package
	studio       *serialstore.Plan
	files        []bookpackage.File
	items        []platform.LibraryWrite
	root         string
	meta         *book.BookMeta
	metaRevision string
	revisions    []string
}

func (r BookPackageResult) problem(status, code string) BookPackageResult {
	r.Status, r.Code = status, code
	return r
}

func (a *App) bookImportBusy(ctx context.Context) bool {
	a.mu.RLock()
	defer a.mu.RUnlock()
	if a.closed || a.workspaceTransition || a.updateRestarting || len(a.projectTransitions) != 0 {
		return true
	}
	for task := range a.workspaceTasks {
		if !task.Finished() {
			return true
		}
	}
	n, err := a.executionRuntime.ActiveSessions(ctx)
	return n != 0 || err != nil
}

// ImportBookPackage re-plans from scratch at the apply boundary. No mutable
// preview files, task handles or client-supplied IDs are treated as authority.
func (a *App) ImportBookPackage(ctx context.Context, data []byte, req BookPackageRequest) BookPackageResult {
	var out BookPackageResult
	if req.Action != "plan" && req.Action != "apply" || req.Policy != "" && req.Policy != "safe" && req.Policy != "merge" ||
		req.Action == "apply" && len(req.PlanID) != 64 || req.Action == "plan" && (req.PlanID != "" || req.Policy == "merge") {
		return out.problem("invalid", "INVALID_REQUEST")
	}
	if !a.bookImportMu.TryLock() {
		return out.problem("busy", "IMPORT_BUSY")
	}
	defer a.bookImportMu.Unlock()
	if a.bookImportBusy(ctx) {
		return out.problem("busy", "PROJECT_BUSY")
	}
	bundle, err := bookpackage.Read(data)
	if err != nil {
		slog.WarnContext(ctx, "book_package_rejected", "phase", "archive", "size", len(data))
		return out.problem("invalid", "INVALID_PACKAGE")
	}
	title := bundle.Title
	if req.Title != "" {
		title = req.Title
	}
	title, err = portablepath.NormalizeComponent(title)
	if err != nil || strings.HasPrefix(title, ".") {
		return out.problem("blocked", "INVALID_TITLE")
	}
	p := &importBookPlan{data: bundle, BookPackageResult: BookPackageResult{
		Title: title, Author: bundle.Author, Description: bundle.Description, Action: "create", Highlights: bundle.Highlights,
		Status: "ready", Conflicts: []BookPackageConflict{},
	}}
	p.receiptRevision = revisionfile.MissingRevision
	p.protected = make(map[string]bool)
	p.Resources = BookResourceVersion{Version: bundle.ResourceVersion, Action: "install"}
	p.describe()
	p.Plugin, err = a.Platform().PlanSerialStudio(bundle.PluginVersion)
	if err != nil {
		if p.Plugin.Action == "busy" {
			return p.problem("busy", "PLUGIN_BUSY")
		}
		return p.problem("blocked", "PLUGIN_CONFLICT")
	}
	if p.Plugin.Action == "upgrade" {
		owner, ownerErr := a.ResourceExchange().ExtensionOwner(ctx, platform.PackageRef{ID: platform.SerialStudioID, Kind: platform.Plugin})
		if ownerErr == nil && (len(owner.Bindings) != 1 || owner.Source.Kind == "github") {
			return p.problem("blocked", "PLUGIN_CONFLICT")
		}
	}
	settings, err := a.SettingsService().Snapshot(appsettings.Global())
	if err != nil || settings.Paths.DenovaDir == "" {
		return p.problem("blocked", "INVALID_TITLE")
	}
	p.root = settings.Paths.DenovaDir
	for _, known := range a.BookAssets().Books() {
		if portablepath.FoldKey(known.Name) == portablepath.FoldKey(title) {
			if p.ProjectID != "" || known.Name != title {
				return p.problem("blocked", "BOOK_MISMATCH")
			}
			p.ProjectID = known.ProjectID
			p.Action = "merge"
		}
	}
	var target project.Layout
	if p.ProjectID != "" {
		lease, err := a.AcquireProjectOperation(ctx, p.ProjectID)
		if err != nil {
			return p.problem("busy", "PROJECT_BUSY")
		}
		defer lease.Release()
		ctx = lease.Context()
		target = lease.Layout()
		if target.Type != project.TypeBook {
			return p.problem("blocked", "BOOK_MISMATCH")
		}
	} else {
		dir, err := project.BookCreationParent(p.root, p.root)
		if err != nil || portablepath.CheckNoCollision(dir, title) != nil {
			return p.problem("blocked", "INVALID_TITLE")
		}
		if _, err := os.Lstat(filepath.Join(dir, title)); !os.IsNotExist(err) {
			return p.problem("blocked", "BOOK_MISMATCH")
		}
	}
	p.studio, err = serialstore.Prepare(target.StoreRoot, bundle.Workspace)
	if errors.Is(err, serialstore.ErrDifferentBook) {
		return p.problem("blocked", "BOOK_MISMATCH")
	}
	if errors.Is(err, serialstore.ErrInvalid) {
		return p.problem("invalid", "INVALID_PACKAGE")
	}
	if err != nil {
		return p.problem("blocked", "STUDIO_CONFLICT")
	}
	if p.studio.Title != bundle.Title || p.studio.Author != bundle.Author || p.studio.SourceHash != bundle.SourceHash {
		return p.problem("invalid", "INVALID_PACKAGE")
	}
	p.Counts.Cards = p.studio.Cards
	if p.studio.Kept > 0 {
		p.conflict("studio", "Serial Studio", p.studio.Kept)
	}
	if p.ProjectID == "" {
		p.files = append(p.files, bundle.Files...)
		p.files = append(p.files, bundle.Resources...)
		p.items = bundle.Items
	} else if code := a.checkBookTarget(ctx, target, p); code != "" {
		return p.problem("blocked", code)
	}
	p.Counts.Add = len(p.files) + len(p.items)
	p.Counts.Update = len(p.updates)
	p.Counts.Keep = p.Counts.Resources + p.Counts.Chapters + len(bundle.Items) - p.Counts.Add - p.Counts.Update
	if p.Counts.Conflicts > 0 {
		p.Status = "conflict"
		p.Code = "LOCAL_CHANGES"
	}
	if p.Action == "merge" && p.Resources.Action == "reuse" && p.Counts.Add == 0 && p.meta == nil && p.studio.ExistingHash != "" && p.Counts.Conflicts == 0 {
		p.Action = "reuse"
	}
	p.PlanID = p.fingerprint(data)
	if req.Action == "plan" {
		return p.BookPackageResult
	}
	if req.PlanID != p.PlanID {
		return p.problem("stale", "PLAN_CHANGED")
	}
	if p.Status == "conflict" && req.Policy != "merge" {
		return p.BookPackageResult
	}
	if a.bookImportBusy(ctx) || ctx.Err() != nil {
		return p.problem("busy", "PROJECT_BUSY")
	}
	return a.commitBookPackage(ctx, p, target)
}

func (p *importBookPlan) fingerprint(data []byte) string {
	h := sha256.New()
	h.Write(data)
	// Project ID, requested target, local revisions and the extension decision
	// bind both the choice of book and the complete conflict list to this plan.
	enc := json.NewEncoder(h)
	_ = enc.Encode(p.BookPackageResult)
	_ = enc.Encode(p.root)
	_ = enc.Encode(p.studio.Revision)
	_ = enc.Encode(p.revisions)
	return hex.EncodeToString(h.Sum(nil))
}

func (a *App) commitBookPackage(ctx context.Context, p *importBookPlan, target project.Layout) BookPackageResult {
	if p.Plugin.Action != "reuse" {
		candidate, grants, err := a.Platform().SerialStudioCandidate(p.data.PluginVersion)
		if err != nil {
			return p.problem("stale", "PLAN_CHANGED")
		}
		defer a.Platform().DiscardCandidate(candidate)
		if _, err = a.InstallExtensionCandidate(ctx, candidate, grants); err != nil {
			slog.WarnContext(ctx, "book_package_plugin_install_failed", "error", err)
			return p.problem("blocked", "PLUGIN_CONFLICT")
		}
	}
	if p.ProjectID == "" {
		created, err := a.CreateBook(ctx, p.root, p.Title, p.Author, p.Description, p.data.Structure)
		if err != nil {
			return p.failure(ctx, "create", err)
		}
		p.ProjectID = created.ProjectID
		op, err := a.AcquireProjectOperation(ctx, created.ProjectID)
		if err != nil {
			return p.failure(ctx, "lease", err)
		}
		defer op.Release()
		ctx = op.Context()
		target = op.Layout()
	}
	// Apply individually revision-checked files under Denova's project lease.
	// A failure can be resumed without deleting an author's intervening edits.
	if len(p.files) > 0 || len(p.updates) > 0 {
		_, err := a.WithProjectFSMutation(ctx, p.ProjectID, func(fs *workspacefs.Service) (WorkspaceMutationHooks, error) {
			for _, f := range p.files {
				if _, err := fs.SaveFile(ctx, f.Path, f.Content, revisionfile.MissingRevision); err != nil {
					return WorkspaceMutationHooks{}, err
				}
			}
			for _, update := range p.updates {
				if err := update.apply(ctx, target, fs); err != nil {
					return WorkspaceMutationHooks{}, err
				}
			}
			return WorkspaceMutationHooks{ScheduleAutoVersion: true}, nil
		})
		if err != nil {
			return p.failure(ctx, "files", err)
		}
	}
	if len(p.items) > 0 {
		resources := platformapp.NewResources(platformHost{a})
		if _, err := resources.CreateLibraryItems(ctx, p.ProjectID, p.items); err != nil {
			return p.failure(ctx, "library", err)
		}
	}
	if p.meta != nil {
		if err := p.fillMetadata(ctx, target); err != nil {
			return p.failure(ctx, "metadata", err)
		}
	}
	p.studio.Receipt(string(p.data.Structure), p.Counts.Chapters, p.Counts.Characters, p.Counts.Settings)
	if err := p.studio.Save(ctx, target.StoreRoot); err != nil {
		return p.failure(ctx, "studio", err)
	}
	if err := p.saveReceipt(ctx, target); err != nil {
		return p.failure(ctx, "receipt", err)
	}
	if _, err := a.syncContinuation(ctx, target, ""); err != nil {
		return p.failure(ctx, "continuation", err)
	}
	p.Workspace = target.ContentRoot
	slog.InfoContext(ctx, "book_package_restored", "project", p.ProjectID, "action", p.Action, "plugin", p.Plugin.Action, "created", p.Counts.Add, "kept", p.Counts.Keep)
	return p.problem("done", "")
}

func (p *importBookPlan) failure(ctx context.Context, phase string, err error) BookPackageResult {
	slog.ErrorContext(ctx, "book_package_interrupted", "project", p.ProjectID, "phase", phase, "error", err)
	return p.problem("partial", fmt.Sprintf("RESTORE_%s", strings.ToUpper(phase)))
}
