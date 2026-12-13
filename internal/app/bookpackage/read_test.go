package bookpackage

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"slices"
	"strings"
	"testing"

	"denova/internal/book"
	"denova/internal/platform"
)

func checksum(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func encode(t *testing.T, value any) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

type fixture struct {
	manifest   manifest
	workspace  workspace
	projection projection
	documents  map[string]string
	extra      []zip.FileHeader
}

func newFixture(t *testing.T) fixture {
	t.Helper()
	source := section{ID: "C1", Start: 1, Title: "Arrival", Text: "\ufeff### Arrival\r\n\tA train.  \r\n> Next stop.\n2. Wait.　\n"}
	digest := checksum([]byte(source.Text))
	item := platform.LibraryItem{ID: "person-1", Name: "Traveller", Type: "character", Content: "Taking the last train.", Enabled: false}
	return fixture{
		manifest:  manifest{Format: "denova/book-package", Version: 1, Title: "Night train", Author: "Test", Description: "A journey", PluginVersion: "1.3.0", Structure: book.StructureVolumes, SourceHash: digest},
		workspace: workspace{Format: "serial-studio/workspace", Version: 1, Title: "Night train", Author: "Test", SourceHash: digest, Sections: encode(t, []section{source})},
		projection: projection{
			Chapters:   encode(t, []chapter{{Path: "chapters/v00001-Home/ch00001-The-station.md", Title: "The station", SourceID: "C1"}}),
			Items:      encode(t, []platform.LibraryWrite{{Item: item, SourceHash: digest}}),
			Highlights: encode(t, []Highlight{{ID: item.ID, Name: item.Name, Kind: item.Type, Summary: "Taking a train."}}),
		},
		documents: map[string]string{"references/guide.md": "Rail guide", "references/01/Index.tsv": "A\tB\n"},
	}
}

func (f fixture) archive(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	z := zip.NewWriter(&buf)
	write := func(name string, data []byte) {
		t.Helper()
		member, err := z.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = member.Write(data); err != nil {
			t.Fatal(err)
		}
		f.manifest.SHA256[name] = checksum(data)
	}
	f.manifest.SHA256 = map[string]string{}
	write("workspace.json", encode(t, f.workspace))
	write("projection.json", encode(t, f.projection))
	for name, data := range f.documents {
		write(name, []byte(data))
	}
	write("manifest.json", encode(t, f.manifest))
	for _, header := range f.extra {
		if _, err := z.CreateHeader(&header); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestReadNativeChapterAndReferences(t *testing.T) {
	fixture := newFixture(t)
	p, err := Read(fixture.archive(t))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(p.Workspace, encode(t, fixture.workspace)) || p.SourceHash != fixture.workspace.SourceHash || p.PluginVersion != "1.3.0" || p.Structure != book.StructureVolumes {
		t.Fatal("package metadata or original workspace changed")
	}
	if len(p.Files) != 1 || p.Files[0].Content != "The station\n\nA train.\n\n\\> Next stop.\n\n2\\. Wait.　\n" {
		t.Fatalf("unexpected Markdown projection: %+v", p.Files)
	}
	if len(p.Items) != 1 || p.Items[0].Item.Enabled || p.Items[0].Item.Name != "Traveller" || len(p.Highlights) != 1 || p.Highlights[0].ID != "person-1" {
		t.Fatal("unexpected library projection")
	}
	if !slices.Equal(p.Resources, []File{{"references/01/Index.tsv", "A\tB\n"}, {"references/guide.md", "Rail guide"}}) {
		t.Fatal("unexpected archive references")
	}
}

func TestSnapshotKeepsEditedTextAndRejectsDamage(t *testing.T) {
	f := newFixture(t)
	f.manifest.Structure = book.StructureChapters
	file := File{Path: "chapters/author.txt", Content: "Edited.\r\n# A heading\r\n"}
	copy := &snapshot{Version: 1, Layout: f.manifest.Structure, SourceHash: f.manifest.SourceHash, Files: encode(t, []File{file}), Items: json.RawMessage("[]")}
	copy.Digest = checksum(encode(t, []any{copy.SourceHash, copy.Layout, copy.Files, copy.Items}))
	f.workspace.NativeCopy = copy
	f.projection = projection{Chapters: encode(t, []chapter{{Path: file.Path}}), Items: copy.Items, Highlights: json.RawMessage("[]")}
	if got, err := Read(f.archive(t)); err != nil || !slices.Equal(got.Files, []File{file}) {
		t.Fatalf("snapshot import failed: %v", err)
	}
	copy.Files = encode(t, []File{{Path: file.Path, Content: "Changed"}})
	if _, err := Read(f.archive(t)); err == nil {
		t.Fatal("snapshot digest was ignored")
	}
	copy.Digest = checksum(encode(t, []any{copy.SourceHash, copy.Layout, copy.Files, copy.Items}))
	f.projection.Chapters = encode(t, []chapter{{Path: "chapters/other.md"}})
	if _, err := Read(f.archive(t)); err == nil {
		t.Fatal("snapshot path change was accepted")
	}
}

func TestRejectUnsafeArchive(t *testing.T) {
	for _, name := range []string{
		"references/../lost.md", "references/.private.md", "references/CON.md", "references/01", "references/tool.exe",
		"references/Guide.md", "references/01/index.tsv", "references/01/Index.tsv/child.md", "references/Guide.md/x.tsv",
		"references/AGENTS.md", "references/folder/claude.md", "references/Agents.OVERRIDE.md", "references/Gemini.md",
		"plugins/payload.js", "/absolute.md", "manifest.JSON",
	} {
		f := newFixture(t)
		f.documents[name] = "Value"
		if _, err := Read(f.archive(t)); err == nil {
			t.Errorf("unsafe path accepted %q", name)
		}
	}
	for _, name := range []string{"references/folder/a.md", "references/Folder/b.md"} {
		f := newFixture(t)
		f.documents[name] = "Value"
		f.documents["references/FOLDER/c.md"] = "Other"
		if _, err := Read(f.archive(t)); err == nil {
			t.Errorf("ambiguous directory accepted %q", name)
		}
	}
	f := newFixture(t)
	f.extra = []zip.FileHeader{{Name: "manifest.json"}}
	if _, err := Read(f.archive(t)); err == nil {
		t.Fatal("duplicate ZIP member accepted")
	}
	f.extra = []zip.FileHeader{{Name: "references/linked.md"}}
	f.extra[0].SetMode(fs.ModeSymlink | 0600)
	if _, err := Read(f.archive(t)); err == nil {
		t.Fatal("symbolic link accepted")
	}
	f = newFixture(t)
	f.extra = []zip.FileHeader{{Name: "references/run.md"}}
	f.extra[0].SetMode(0755)
	if _, err := Read(f.archive(t)); err == nil {
		t.Fatal("executable member accepted")
	}
	f = newFixture(t)
	f.documents["references/big.md"] = strings.Repeat("x", maxReferenceBytes+1)
	if _, err := Read(f.archive(t)); err == nil {
		t.Fatal("oversized ZIP member accepted")
	}
}

func TestRejectMismatchedProjection(t *testing.T) {
	for name, mutate := range map[string]func(*fixture){
		"changed source":  func(f *fixture) { f.workspace.Sections = encode(t, []section{{ID: "C1", Text: "Altered"}}) },
		"foreign book":    func(f *fixture) { f.manifest.Title = "Some other book" },
		"invalid version": func(f *fixture) { f.manifest.PluginVersion = "*" },
		"arbitrary path": func(f *fixture) {
			f.projection.Chapters = encode(t, []chapter{{Path: "agents/x/y.md", SourceID: "C1", Title: "Title"}})
		},
		"hidden chapter": func(f *fixture) {
			f.projection.Chapters = encode(t, []chapter{{Path: "chapters/dir/.a.md", SourceID: "C1", Title: "Title"}})
		},
		"inconsistent layout": func(f *fixture) { f.manifest.Structure = book.StructureSections },
		"unmapped chapter": func(f *fixture) {
			f.projection.Chapters = encode(t, []chapter{{Path: "chapters/dir/1.md", SourceID: "missing", Title: "Title"}})
		},
		"foreign record": func(f *fixture) {
			f.projection.Items = bytes.ReplaceAll(f.projection.Items, []byte(f.manifest.SourceHash), []byte("unrelated"))
		},
		"repeated key": func(f *fixture) {
			f.projection.Items = bytes.Replace(f.projection.Items, []byte(`"item":`), []byte(`"item":{},"item":`), 1)
		},
		"stale update": func(f *fixture) {
			f.projection.Items = bytes.Replace(f.projection.Items, []byte(`"item":`), []byte(`"baseRevision":"x","item":`), 1)
		},
		"image upload": func(f *fixture) {
			f.projection.Items = bytes.Replace(f.projection.Items, []byte(`"item":{`), []byte(`"item":{"image":{},`), 1)
		},
		"custom category": func(f *fixture) {
			f.projection.Items = bytes.ReplaceAll(f.projection.Items, []byte("character"), []byte("removed"))
		},
		"spoofed highlight": func(f *fixture) {
			f.projection.Highlights = bytes.ReplaceAll(f.projection.Highlights, []byte("Traveller"), []byte("New"))
		},
		"unsolicited document": func(f *fixture) { f.extra = []zip.FileHeader{{Name: "references/unlisted.md"}} },
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			mutate(&f)
			if _, err := Read(f.archive(t)); err == nil {
				t.Fatal("invalid archive accepted")
			}
		})
	}
}
