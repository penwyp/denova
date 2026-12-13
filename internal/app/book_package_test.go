package app

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"denova/config"
	"denova/internal/app/bookpackage"
	"denova/internal/app/serialstore"
	"denova/internal/book"
	"denova/internal/book/lore"
	"denova/internal/platform"
)

const (
	importBookTitle   = "The Midnight Station"
	importChapterPath = "chapters/v00001-Home/ch00001-Arrival.md"
	importBookNotes   = "Read the timetable.\n"
)

func newBookImportApp(t *testing.T) *App {
	t.Helper()
	a, err := New(t.Context(), &config.Config{OpenAIModel: "test-model", DenovaDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close() })
	return a
}

// Use a self-contained package so these tests start with no real manuscript,
// local books or preinstalled extensions.
func testBookPackage(t *testing.T, prose string) []byte {
	t.Helper()
	return versionedBookPackage(t, prose, importBookNotes, "1.0.0")
}

func versionedBookPackage(t *testing.T, prose, notes, resourceVersion string) []byte {
	t.Helper()
	sum := func(data []byte) string {
		raw := sha256.Sum256(data)
		return hex.EncodeToString(raw[:])
	}
	encode := func(value any) []byte {
		data, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	source := "Arrival\n" + prose + "\n"
	hash := sum([]byte(source))
	desc := "An encounter on a deserted platform."
	workspace := map[string]any{
		"format": "serial-studio/workspace", "version": 1, "title": importBookTitle,
		"author": "Test Author", "sourceHash": hash, "plan": "Find the driver.",
		"sections": []map[string]any{{"id": "C1", "arc": "Home", "title": "Arrival", "text": source, "start": 1}},
		"cards": []map[string]any{{
			"id": "passenger", "kind": "character", "title": "Rose", "body": "The last passenger.",
			"refs": []map[string]any{{"s": "C1", "l": 2}}, "tags": []string{"rail"},
		}},
		"reviews": map[string]any{},
	}
	projection := map[string]any{
		"chapters": []map[string]string{{"path": importChapterPath, "title": "Arrival", "sourceId": "C1"}},
		"items": []platform.LibraryWrite{
			{Item: platform.LibraryItem{ID: "person-1", Name: "Rose", Type: "character", Content: "The last passenger."}, SourceHash: hash},
			{Item: platform.LibraryItem{ID: "world-1", Name: "The station", Type: "world", Content: "Only opens at midnight."}, SourceHash: hash},
		},
		"highlights": []bookpackage.Highlight{{ID: "person-1", Kind: "character", Name: "Rose", Summary: "The last passenger."}},
	}
	var data bytes.Buffer
	z := zip.NewWriter(&data)
	checksums := map[string]string{}
	add := func(name string, body []byte) {
		header := &zip.FileHeader{Name: name, Method: zip.Deflate}
		header.SetMode(0600)
		w, err := z.CreateHeader(header)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(body); err != nil {
			t.Fatal(err)
		}
		checksums[name] = sum(body)
	}
	add("workspace.json", encode(workspace))
	add("projection.json", encode(projection))
	add("references/rail-notes.md", []byte(notes))
	add("manifest.json", encode(map[string]any{
		"format": "denova/book-package", "version": 1, "title": importBookTitle, "author": "Test Author",
		"resourceVersion": resourceVersion,
		"sourceHash":      hash, "pluginVersion": "1.3.0", "structure": "volumes", "description": desc, "sha256": checksums,
	}))
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return data.Bytes()
}

func TestBookPackageOneImportAndReplay(t *testing.T) {
	a := newBookImportApp(t)
	ctx := t.Context()
	data := testBookPackage(t, "The train arrived.")
	plan := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "plan"})
	if plan.Status != "ready" || plan.PlanID == "" || plan.Plugin.Action != "install" || plan.Workspace != "" ||
		plan.Counts.Volumes != 1 || plan.Counts.Add != 4 || plan.Counts.Keep != 0 ||
		plan.Counts.Chapters != 1 || plan.Counts.Cards != 1 || plan.Counts.Characters != 1 ||
		plan.Counts.Settings != 1 || plan.Counts.Resources != 1 {
		t.Fatalf("unexpected plan: %+v", plan)
	}
	if got := a.ImportBookPackage(ctx, testBookPackage(t, "A replacement file."), BookPackageRequest{Action: "apply", PlanID: plan.PlanID}); got.Status != "stale" {
		t.Fatalf("a plan was not bound to the selected file: %+v", got)
	}
	if len(a.BookAssets().Books()) != 0 {
		t.Fatal("planning or a stale import created a book")
	}
	if items, err := a.Platform().List(platform.Plugin); err != nil || len(items) != 0 {
		t.Fatalf("planning or a stale import installed a plugin: %d %v", len(items), err)
	}
	done := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "apply", PlanID: plan.PlanID})
	if done.Status != "done" || done.ProjectID == "" || done.Workspace == "" {
		t.Fatalf("first import: %+v", done)
	}
	meta, err := a.BookAssets().Info(done.Workspace)
	if err != nil || meta.Title != importBookTitle || meta.Author != "Test Author" || meta.Description != "An encounter on a deserted platform." {
		t.Fatalf("missing imported metadata: %+v %v", meta, err)
	}
	_, summary, err := a.ProjectBook().Summary(ctx, done.ProjectID)
	if err != nil || summary.Structure != book.StructureVolumes || len(summary.Chapters) != 1 || summary.Chapters[0].Path != importChapterPath {
		t.Fatalf("native outline: %+v %v", summary, err)
	}
	files := book.NewService(done.Workspace)
	if body, err := files.ReadFile(importChapterPath); err != nil || body != "Arrival\n\nThe train arrived.\n" {
		t.Fatalf("native text: %q %v", body, err)
	}
	if body, err := files.ReadFile(done.ReferencePath); err != nil || body != importBookNotes {
		t.Fatalf("reference link: %q %v", body, err)
	}
	if len(done.Highlights) != 1 || done.Highlights[0].ID != "person-1" {
		t.Fatalf("missing character shortcut: %+v", done.Highlights)
	}
	_, layout, err := a.projectRegistry.Resolve(done.ProjectID, true)
	if err != nil {
		t.Fatal(err)
	}
	pkg, err := bookpackage.Read(data)
	if err != nil {
		t.Fatal(err)
	}
	studio, err := serialstore.Prepare(layout.StoreRoot, pkg.Workspace)
	if err != nil || studio.ExistingHash != pkg.SourceHash || studio.Cards != 1 {
		t.Fatalf("private workspace unavailable: %v", err)
	}
	owner, err := a.ResourceExchange().ExtensionOwner(ctx, platform.PackageRef{Kind: platform.Plugin, ID: platform.SerialStudioID})
	if err != nil || len(owner.Bindings) != 1 {
		t.Fatalf("plugin not registered by the resource manager: %v", err)
	}
	replay := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "plan"})
	if replay.Status != "ready" || replay.Plugin.Action != "reuse" || replay.Resources.Action != "reuse" ||
		replay.Counts.Add != 0 || replay.Counts.Keep != 4 || replay.Counts.Conflicts != 0 {
		t.Fatalf("unchanged package was not reusable: %+v", replay)
	}
	repeated := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "apply", PlanID: replay.PlanID})
	if repeated.Status != "done" || repeated.ProjectID != done.ProjectID || len(a.BookAssets().Books()) != 1 {
		t.Fatalf("duplicate book: %+v", repeated)
	}
	entries, err := lore.NewStore(done.Workspace).ListAll()
	if err != nil || len(entries) != 2 {
		t.Fatalf("expected two unique library entries: %d %v", len(entries), err)
	}
}

func TestBookPackageVersionedReferenceUpdates(t *testing.T) {
	a := newBookImportApp(t)
	ctx := t.Context()
	const prose = "The train arrived."
	preview := func(data []byte) BookPackageResult {
		return a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "plan"})
	}
	apply := func(data []byte, plan BookPackageResult, policy string) BookPackageResult {
		return a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "apply", PlanID: plan.PlanID, Policy: policy})
	}
	base := testBookPackage(t, prose)
	first := apply(base, preview(base), "")
	if first.Status != "done" || first.Resources.Action != "install" {
		t.Fatalf("initial package import: %+v", first)
	}
	files := book.NewService(first.Workspace)
	checkState := func(version, notes string) {
		t.Helper()
		receipt, err := a.BookImportReceipt(ctx, first.ProjectID)
		if err != nil || receipt == nil || receipt.Status != "done" || receipt.PlanID != "" ||
			receipt.ProjectID != first.ProjectID || receipt.Workspace != first.Workspace ||
			receipt.Resources.Version != version || receipt.ReferencePath != first.ReferencePath {
			t.Fatalf("unexpected receipt for %s: %+v %v", version, receipt, err)
		}
		if got, err := files.ReadFile(receipt.ReferencePath); err != nil || got != notes {
			t.Fatalf("unexpected reference for %s: %q %v", version, got, err)
		}
	}
	checkState("1.0.0", importBookNotes)
	if same := preview(versionedBookPackage(t, prose, "A different edition.", "1.0.0")); same.Status != "conflict" ||
		same.Resources.Action != "merge" || same.Counts.Update != 0 {
		t.Fatalf("changed content reused a version without review: %+v", same)
	}

	const revised = "Check the new timetable.\n"
	update := versionedBookPackage(t, prose, revised, "1.1.0")
	plan := preview(update)
	if plan.Status != "conflict" || plan.Resources.Action != "upgrade" || plan.Resources.Installed != "1.0.0" ||
		plan.Counts.Update != 1 || plan.Counts.Keep != 3 || plan.Counts.Add != 0 {
		t.Fatalf("expected one reference update: %+v", plan)
	}
	if result := apply(update, plan, ""); result.Status != "conflict" {
		t.Fatalf("unconfirmed upgrade: %+v", result)
	}
	checkState("1.0.0", importBookNotes)
	if result := apply(update, plan, "merge"); result.Status != "done" || result.Counts.Update != 1 {
		t.Fatalf("accepted upgrade: %+v", result)
	}
	checkState("1.1.0", revised)
	_, layout, err := a.projectRegistry.Resolve(first.ProjectID, true)
	if err != nil {
		t.Fatal(err)
	}
	backups := filepath.Join(layout.StoreRoot, "backups", "book-import")
	entries, err := os.ReadDir(backups)
	if err != nil || len(entries) != 1 {
		t.Fatalf("expected a single private backup: %d %v", len(entries), err)
	}
	if body, err := os.ReadFile(filepath.Join(backups, entries[0].Name())); err != nil || string(body) != importBookNotes {
		t.Fatalf("missing original reference in backup: %q %v", body, err)
	}
	if old := preview(base); old.Status != "blocked" || old.Resources.Action != "older" || old.Resources.Installed != "1.1.0" {
		t.Fatalf("downgrade was allowed: %+v", old)
	}

	const local = "My own station notes.\n"
	if err := files.WriteFile(first.ReferencePath, local); err != nil {
		t.Fatal(err)
	}
	next := versionedBookPackage(t, prose, "Timetable for next year.", "1.2.0")
	plan = preview(next)
	if plan.Status != "conflict" || plan.Resources.Action != "upgrade" || plan.Counts.Update != 0 || plan.Counts.Keep != 4 {
		t.Fatalf("manual edit marked for replacement: %+v", plan)
	}
	if result := apply(next, plan, "merge"); result.Status != "done" {
		t.Fatalf("merge after local edit: %+v", result)
	}
	checkState("1.2.0", local)
}

func TestBookPackageResumesPartiallyPopulatedLegacyBook(t *testing.T) {
	a := newBookImportApp(t)
	ctx := t.Context()
	legacy, err := a.CreateBook(ctx, a.cfg.DataDir(), importBookTitle, "Local Author", "", book.StructureVolumes)
	if err != nil {
		t.Fatal(err)
	}
	files := book.NewService(legacy.Workspace)
	if err := files.WriteFile(importChapterPath, "Arrival\n\nThe train arrived.\n"); err != nil {
		t.Fatal(err)
	}
	data := testBookPackage(t, "The train arrived.")
	plan := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "plan"})
	if plan.Status != "conflict" || plan.ProjectID != legacy.ProjectID || plan.Counts.Keep != 1 || plan.Counts.Add != 3 {
		t.Fatalf("incorrect legacy adoption plan: %+v", plan)
	}
	done := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "apply", PlanID: plan.PlanID, Policy: "merge"})
	if done.Status != "done" || done.ProjectID != legacy.ProjectID {
		t.Fatalf("recovery: %+v", done)
	}
	meta, err := a.BookAssets().Info(legacy.Workspace)
	if err != nil || meta.Author != "Local Author" || meta.Description != "An encounter on a deserted platform." {
		t.Fatalf("expected only missing metadata to change: %+v %v", meta, err)
	}
	if body, err := files.ReadFile(done.ReferencePath); err != nil || body != importBookNotes {
		t.Fatalf("missing reference not restored: %q %v", body, err)
	}
}

func TestBookPackageMergesWithLocalEditsOnlyAfterFreshPlan(t *testing.T) {
	a := newBookImportApp(t)
	ctx := t.Context()
	data := testBookPackage(t, "The train arrived.")
	plan := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "plan"})
	done := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "apply", PlanID: plan.PlanID})
	if done.Status != "done" {
		t.Fatalf("setup: %+v", done)
	}
	before := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "plan"})
	files := book.NewService(done.Workspace)
	const local = "The author changed the ending."
	if err := files.WriteFile(importChapterPath, local); err != nil {
		t.Fatal(err)
	}
	got := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "apply", PlanID: before.PlanID, Policy: "merge"})
	if got.Status != "stale" {
		t.Fatalf("an out-of-date plan remained usable: %+v", got)
	}
	store := lore.NewStore(done.Workspace)
	person, err := store.Get("person-1")
	if err != nil {
		t.Fatal(err)
	}
	edited, err := store.Update(person.ID, lore.ItemInput{
		Name: person.Name, Type: person.Type, Content: "An early commuter.", BaseRevision: person.UpdatedAt,
	})
	if err != nil {
		t.Fatal(err)
	}
	conflict := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "plan"})
	if conflict.Status != "conflict" || conflict.Counts.Conflicts < 2 || conflict.PlanID == "" {
		t.Fatalf("expected chapter and character conflicts: %+v", conflict)
	}
	got = a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "apply", PlanID: conflict.PlanID})
	if got.Status != "conflict" {
		t.Fatalf("implicit conflict resolution: %+v", got)
	}
	got = a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "apply", PlanID: conflict.PlanID, Policy: "merge"})
	if got.Status != "done" || got.ProjectID != done.ProjectID {
		t.Fatalf("explicit merge: %+v", got)
	}
	if body, err := files.ReadFile(importChapterPath); err != nil || body != local {
		t.Fatalf("chapter overwrite: %q %v", body, err)
	}
	if saved, err := store.Get(person.ID); err != nil || saved.UpdatedAt != edited.UpdatedAt || saved.Content != edited.Content {
		t.Fatalf("character overwrite: %+v %v", saved, err)
	}
	if other := a.ImportBookPackage(ctx, testBookPackage(t, "Different source."), BookPackageRequest{Action: "plan"}); other.Status != "blocked" {
		t.Fatalf("different source was allowed to merge: %+v", other)
	}
}

func TestBookPackageGuardsAndAlternateTitle(t *testing.T) {
	a := newBookImportApp(t)
	ctx := t.Context()
	data := testBookPackage(t, "The train arrived.")
	if result := a.ImportBookPackage(ctx, []byte("broken"), BookPackageRequest{Action: "plan"}); result.Status != "invalid" {
		t.Fatalf("invalid archive accepted: %+v", result)
	}
	a.bookImportMu.Lock()
	busy := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "plan"})
	a.bookImportMu.Unlock()
	if busy.Status != "busy" {
		t.Fatalf("another importer already owns the lock: %+v", busy)
	}
	old, err := a.CreateBook(ctx, a.cfg.DataDir(), importBookTitle, "Another author", "Do not change", book.StructureChapters)
	if err != nil {
		t.Fatal(err)
	}
	if result := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "plan"}); result.Status != "blocked" {
		t.Fatalf("mismatched existing book was eligible: %+v", result)
	}
	const separate = "A Different Station"
	plan := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "plan", Title: separate})
	if plan.Status != "ready" || plan.PlanID == "" {
		t.Fatalf("alternate title: %+v", plan)
	}
	done := a.ImportBookPackage(ctx, data, BookPackageRequest{Action: "apply", Title: separate, PlanID: plan.PlanID})
	if done.Status != "done" || done.ProjectID == old.ProjectID || len(a.BookAssets().Books()) != 2 {
		t.Fatalf("did not import a separate project: %+v", done)
	}
	if previous, err := a.BookAssets().Info(old.Workspace); err != nil || previous.Title != importBookTitle || previous.Description != "Do not change" {
		t.Fatalf("changed unrelated book: %+v %v", previous, err)
	}
	if current, err := a.BookAssets().Info(done.Workspace); err != nil || current.Title != separate {
		t.Fatalf("incorrect alternate title: %+v %v", current, err)
	}
}
