package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"denova/internal/app/continuation"
	"denova/internal/book"
)

func TestImportedContinuationTracksTheManuscriptAndKeepsAuthorEdits(t *testing.T) {
	a := newBookImportApp(t)
	ctx := t.Context()
	data := testBookPackage(t, "The train arrived.")
	plan := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "plan"})
	done := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "apply", PlanID: plan.PlanID})
	if done.Status != "done" {
		t.Fatal(done.Status)
	}
	files := book.NewService(done.Workspace)
	for _, path := range []string{"setting/progress.md", "setting/outline.md", "setting/character-states.md", "references/continuation.md"} {
		if body, err := files.ReadFile(path); err != nil || len(body) == 0 {
			t.Fatalf("missing handoff document: %s", path)
		}
	}
	read := func(sync bool) *continuation.Status {
		t.Helper()
		result, err := a.BookContinuation(ctx, done.ProjectID, sync, "en-US")
		if err != nil || result == nil {
			t.Fatal(err)
		}
		return result
	}
	if res := read(false); res.Status != "ready" || res.Prompt != "" || res.Stored != 2 || res.Enabled != 0 || res.Next != 2 || res.Cards != 1 {
		t.Fatalf("wrong initial status %+v", res)
	}
	ready := read(true)
	if ready.Prompt == "" || ready.Revision == "" || len(ready.Preserved) > 0 {
		t.Fatal(ready)
	}
	_, layout, err := a.projectRegistry.Resolve(done.ProjectID, true)
	if err != nil {
		t.Fatal(err)
	}
	turn := func(r string) (string, error) {
		return continuation.Turn(ctx, done.ProjectID, done.Workspace, layout.StoreRoot, r)
	}
	text, err := turn(ready.Revision)
	if err != nil || !strings.Contains(text, "The train arrived.") || !strings.Contains(text, "Find the driver") {
		t.Fatal(text, err)
	}
	if _, err := continuation.Turn(ctx, "other", done.Workspace, layout.StoreRoot, ready.Revision); err == nil {
		t.Fatal("cross-project token")
	}
	change := func(path, body string) {
		t.Helper()
		if err := files.WriteFile(path, body); err != nil {
			t.Fatal(err)
		}
	}
	change("chapters/v00001-Home/ch00002-Departure.md", "# Departure\n")
	if got := read(false); got.Path != importChapterPath {
		t.Fatalf("empty placeholder displaced the cursor: %+v", got)
	}
	change("setting/character-states.md", "By the author")
	change("setting/continuation-decisions.md", "Use the northern station.")
	change("chapters/v00001-Home/ch00002-Departure.md", "Departure\n\nShe waved goodbye.")
	if _, err := turn(ready.Revision); err == nil {
		t.Fatal("stale turn allowed")
	}
	if got := read(false); got.Status != "stale" || got.Next != 3 {
		t.Fatal(got)
	}
	next := read(true)
	if next.Status != "ready" || len(next.Preserved) != 2 {
		t.Fatal(next)
	}
	text, err = turn(next.Revision)
	if err != nil || !strings.Contains(text, "She waved goodbye") || !strings.Contains(text, "Use the northern station.") {
		t.Fatal(text, err)
	}
	if body, _ := files.ReadFile("setting/character-states.md"); body != "By the author" {
		t.Fatal(body)
	}
	if again := read(true); again.Revision != next.Revision || len(again.Preserved) != 2 {
		t.Fatal(again)
	}
	change("chapters/v00001-Home/ch00002-Departure.md", "Departure\n\nShe waved goodbye!")
	if _, err := turn(next.Revision); err == nil {
		t.Fatal("same-size change did not invalidate turn")
	}
}

func TestImportedContinuationBackfillsLegacyFilesOnDemand(t *testing.T) {
	a := newBookImportApp(t)
	ctx := t.Context()
	data := testBookPackage(t, "The train arrived.")
	plan := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "plan"})
	done := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "apply", PlanID: plan.PlanID})
	if done.Status != "done" {
		t.Fatal(done.Status)
	}
	_, layout, err := a.projectRegistry.Resolve(done.ProjectID, true)
	if err != nil {
		t.Fatal(err)
	}
	files := book.NewService(done.Workspace)
	// Recreate the previous release's layout with an author's existing outline.
	if err := os.Remove(filepath.Join(layout.StoreRoot, "continuation.json")); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{"setting/progress.md", "setting/character-states.md", "setting/continuation-decisions.md", "references/continuation.md"} {
		if err := files.Delete(p); err != nil {
			t.Fatal(err)
		}
	}
	const outline = "The arrival is delayed until winter."
	if err := files.WriteFile("setting/outline.md", outline); err != nil {
		t.Fatal(err)
	}
	initial, err := a.BookContinuation(ctx, done.ProjectID, false, "en-US")
	if err != nil || initial == nil || initial.Status != "missing" || initial.Cards != 1 || initial.Revision != "" || initial.Prompt != "" {
		t.Fatalf("expected a read-only inspection of an older import: %+v %v", initial, err)
	}
	if _, err := os.Stat(filepath.Join(done.Workspace, "setting", "progress.md")); !os.IsNotExist(err) {
		t.Fatalf("inspection wrote a document: %v", err)
	}
	ready, err := a.BookContinuation(ctx, done.ProjectID, true, "en-US")
	if err != nil || ready == nil || ready.Status != "ready" || len(ready.Documents) != 5 ||
		len(ready.Preserved) != 1 || ready.Preserved[0] != "setting/outline.md" {
		t.Fatalf("legacy sync did not restore only missing files: %+v %v", ready, err)
	}
	packet, err := continuation.Turn(ctx, done.ProjectID, done.Workspace, layout.StoreRoot, ready.Revision)
	if err != nil || !strings.Contains(packet, outline) || strings.Contains(packet, "Find the driver.") {
		t.Fatal("existing author outline must take precedence over imported plans")
	}
}
