package app

import (
	"context"
	"log/slog"

	"denova/internal/app/continuation"
	"denova/internal/project"
	workspacefs "denova/internal/workspace/fs"
)

// BookContinuation is local to the selected Project. Opening a conversation
// only inspects state. The explicit sync action also works on older imports.
func (a *App) BookContinuation(ctx context.Context, id string, sync bool, locale string) (*continuation.Status, error) {
	if sync {
		if !a.bookImportMu.TryLock() {
			return nil, continuation.ErrChanged
		}
		defer a.bookImportMu.Unlock()
		if a.bookImportBusy(ctx) {
			return nil, continuation.ErrChanged
		}
	}
	op, err := a.AcquireProjectOperation(ctx, id)
	if err != nil {
		return nil, err
	}
	defer op.Release()
	target := op.Layout()
	if target.Type != project.TypeBook {
		return nil, nil
	}
	if !sync {
		result, err := continuation.Inspect(op.Context(), id, target.ContentRoot, target.StoreRoot)
		if err == nil && result != nil && result.Status == "missing" {
			record, _, err := loadBookReceipt(op.Context(), target)
			if err != nil {
				return nil, err
			}
			if record != nil {
				result.Cards = record.Summary.Counts.Cards
			}
		}
		return result, err
	}
	return a.syncContinuation(op.Context(), target, locale)
}

// The importer already holds the import lock and the project lease.
func (a *App) syncContinuation(ctx context.Context, target project.Layout, locale string) (*continuation.Status, error) {
	var result *continuation.Status
	_, err := a.WithProjectFSMutation(ctx, target.ProjectID, func(_ *workspacefs.Service) (WorkspaceMutationHooks, error) {
		status, changed, err := continuation.Sync(ctx, target.ProjectID, target.ContentRoot, target.StoreRoot, locale)
		result = status
		return WorkspaceMutationHooks{ScheduleAutoVersion: changed}, err
	})
	if err != nil {
		slog.WarnContext(ctx, "continuation_sync_failed", "project", target.ProjectID, "error", err)
	} else if result != nil {
		slog.InfoContext(ctx, "continuation_synchronized", "project", target.ProjectID, "status", result.Status, "preserved", len(result.Preserved))
	}
	return result, err
}
