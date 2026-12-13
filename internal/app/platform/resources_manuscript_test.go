package platform

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"denova/internal/book"
	"denova/internal/platform"
	"denova/internal/project"
	workspacefs "denova/internal/workspace/fs"
)

type manuscriptBookHost struct {
	ResourceHost
	layout   project.Layout
	ctx      context.Context
	released bool
}

func (host *manuscriptBookHost) AcquireProject(ctx context.Context, id string) (ProjectLease, error) {
	host.ctx, host.released = ctx, false
	return host, nil
}
func (host *manuscriptBookHost) Context() context.Context { return host.ctx }
func (host *manuscriptBookHost) Layout() project.Layout   { return host.layout }
func (host *manuscriptBookHost) Release()                 { host.released = true }

func newManuscriptBookHost(t *testing.T) *manuscriptBookHost {
	t.Helper()
	root := t.TempDir()
	t.Cleanup(func() { _ = workspacefs.ForgetWorkspace(root) })
	return &manuscriptBookHost{layout: project.Layout{
		ProjectID: "book", Type: project.TypeBook, ContentRoot: root, StoreRoot: t.TempDir(),
	}}
}

func TestProjectManuscriptFollowsNativePresetAndOrder(t *testing.T) {
	host := newManuscriptBookHost(t)
	root := host.layout.ContentRoot
	verify := func(want book.ChapterStructure, paths ...string) {
		t.Helper()
		got, err := NewResources(host).ReadProjectManuscript(t.Context(), "book")
		if err != nil || !host.released || got.Structure != string(want) || got.Paths == nil || !slices.Equal(got.Paths, paths) {
			t.Fatalf("got %+v, released %v, error %v", got, host.released, err)
		}
	}
	verify(book.StructureChapters)
	if err := book.InitializeChapterStructure(root, book.StructureSections); err != nil {
		t.Fatal(err)
	}
	verify(book.StructureSections)
	if err := os.Remove(filepath.Join(root, "chapters", ".structure.json")); err != nil {
		t.Fatal(err)
	}
	first, last := "chapters/v00001-Start/ch00001-A.md", "chapters/v00002-End/ch00001-B.txt"
	for _, path := range []string{last, first, "chapters/.hidden/notes.md", "chapters/.private.txt", "chapters/cover.png", "notes/misc.md"} {
		file := filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte("prose"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	verify(book.StructureVolumes, first, last)
}

func TestProjectManuscriptRejectsForeignAndLinkedContent(t *testing.T) {
	deny := func(t *testing.T, host *manuscriptBookHost) {
		t.Helper()
		got, err := NewResources(host).ReadProjectManuscript(t.Context(), "book")
		if err == nil || !host.released || got.Structure != "" || len(got.Paths) != 0 {
			t.Fatalf("unexpected projection %+v or lease state %v, error %v", got, host.released, err)
		}
		if status, _ := platform.ErrorResponse(err); status != 403 {
			t.Fatalf("expected permission denied, got %d %v", status, err)
		}
	}
	host := newManuscriptBookHost(t)
	host.layout.Type = project.TypeGeneral
	deny(t, host)
	host.layout.Type, host.layout.ProjectID = project.TypeBook, "foreign"
	deny(t, host)
	t.Run("linked project", func(t *testing.T) {
		host := newManuscriptBookHost(t)
		link := filepath.Join(t.TempDir(), "book")
		if err := os.Symlink(host.layout.ContentRoot, link); err != nil {
			t.Skipf("symlinks unavailable: %v", err)
		}
		host.layout.ContentRoot = link
		deny(t, host)
	})
	for _, path := range []string{"chapters", "chapters/.structure.json", "chapters/part", "chapters/part/leaf.md"} {
		t.Run(path, func(t *testing.T) {
			host := newManuscriptBookHost(t)
			link := filepath.Join(host.layout.ContentRoot, path)
			if err := os.MkdirAll(filepath.Dir(link), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(t.TempDir(), link); err != nil {
				t.Skipf("symlinks unavailable: %v", err)
			}
			deny(t, host)
		})
	}
}
