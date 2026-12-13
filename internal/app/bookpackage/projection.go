package bookpackage

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	oldjson "encoding/json"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"path"
	"reflect"
	"regexp"
	"strings"
	"unicode"

	"denova/internal/book"
	"denova/internal/book/lore"
	"denova/internal/platform"
)

type workspace struct {
	Format     string             `json:"format"`
	Version    int                `json:"version"`
	Title      string             `json:"title"`
	Author     string             `json:"author"`
	SourceHash string             `json:"sourceHash"`
	Sections   oldjson.RawMessage `json:"sections"`
	NativeCopy *snapshot          `json:"nativeCopy"`
}

type snapshot struct {
	Version    int                   `json:"version"`
	SourceHash string                `json:"sourceHash"`
	Layout     book.ChapterStructure `json:"layout"`
	Files      oldjson.RawMessage    `json:"files"`
	Items      oldjson.RawMessage    `json:"items"`
	Digest     string                `json:"digest"`
}

type projection struct {
	Chapters   oldjson.RawMessage `json:"chapters"`
	Items      oldjson.RawMessage `json:"items"`
	Highlights oldjson.RawMessage `json:"highlights"`
}

type section struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Text  string `json:"text"`
	Arc   string `json:"arc"`
	Start int    `json:"start"`
}

type chapter struct {
	Path     string `json:"path"`
	SourceID string `json:"sourceId"`
	Title    string `json:"title"`
}

// Decode one element at a time so an array of empty objects cannot force an
// allocation proportional to its length times the decoded struct size.
func array[T any](raw oldjson.RawMessage, limit int, visit func(T) error) error {
	decoder := jsontext.NewDecoder(bytes.NewReader(raw))
	if start, err := decoder.ReadToken(); err != nil || start.Kind() != '[' {
		return errors.New("expected a book package array")
	}
	for n := 0; decoder.PeekKind() != ']'; n++ {
		if n >= limit {
			return errors.New("book package array exceeds entry limit")
		}
		var entry T
		if err := json.UnmarshalDecode(decoder, &entry, json.RejectUnknownMembers(true)); err != nil {
			return err
		}
		if err := visit(entry); err != nil {
			return err
		}
	}
	return nil
}

func (p *Package) project(data []byte) error {
	var w workspace
	// Studio owns the complete workspace schema, including review and author
	// state. Read only the fields needed to bind the native projections.
	if err := json.Unmarshal(p.Workspace, &w); err != nil || w.Format != "serial-studio/workspace" || w.Version != 1 || w.SourceHash != p.SourceHash || w.Title != p.Title || w.Author != p.Author {
		return errors.New("workspace metadata does not match manifest")
	}
	var projected projection
	if err := json.Unmarshal(data, &projected, json.RejectUnknownMembers(true)); err != nil {
		return fmt.Errorf("invalid book projection: %w", err)
	}
	sections := map[string]section{}
	digest := sha256.New()
	if err := array(w.Sections, 150000, func(s section) error {
		if s.ID == "" || s.Text == "" || sections[s.ID].ID != "" {
			return errors.New("invalid source section")
		}
		sections[s.ID] = s
		digest.Write([]byte(s.Text))
		return nil
	}); err != nil {
		return err
	}
	if len(sections) == 0 || hex.EncodeToString(digest.Sum(nil)) != p.SourceHash {
		return errors.New("invalid source hash")
	}
	if err := p.chapters(projected.Chapters, sections, w.NativeCopy); err != nil {
		return err
	}
	if err := p.library(projected.Items, projected.Highlights); err != nil {
		return err
	}
	if w.NativeCopy != nil {
		return p.checkSnapshot(w.NativeCopy)
	}
	return nil
}

var heading = regexp.MustCompile(`^#{1,6}[\s\p{Zs}]+`)

// The table of contents can use a different title from a source edition.
// Strip its first line only if it actually names the source chapter.
// SourceMarkdown renders an imported source exactly as in the native editor.
func SourceMarkdown(text, original, title string) string {
	text = strings.TrimPrefix(text, "\ufeff")
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
	first, body, _ := strings.Cut(text, "\n")
	first = strings.TrimSpace(first)
	original = strings.TrimSpace(original)
	if original != "" && (first == original || heading.ReplaceAllString(first, "") == original) {
		text = body
	}
	return book.FormatPlainTextChapterForMarkdown(title + "\n" + text)
}

func (p *Package) chapters(raw oldjson.RawMessage, sections map[string]section, copy *snapshot) error {
	depth := map[book.ChapterStructure]int{book.StructureChapters: 1, book.StructureVolumes: 2, book.StructureSections: 3}[p.Structure]
	paths := pathSet{}
	if err := array(raw, 99999, func(ch chapter) error {
		if err := paths.add(ch.Path); err != nil {
			return err
		}
		ext := strings.ToLower(path.Ext(ch.Path))
		if !strings.HasPrefix(ch.Path, "chapters/") || strings.Count(ch.Path, "/") != depth || (ext != ".md" && !(copy != nil && ext == ".txt")) {
			return errors.New("invalid manuscript path or depth")
		}
		file := File{Path: ch.Path}
		if copy == nil {
			s, ok := sections[ch.SourceID]
			if !ok || strings.TrimSpace(ch.Title) == "" || strings.ContainsAny(ch.Title, "\r\n\x00") {
				return errors.New("invalid chapter source or title")
			}
			delete(sections, ch.SourceID)
			file.Content = SourceMarkdown(s.Text, s.Title, ch.Title)
			if !validChapter(file) {
				return errors.New("invalid native chapter content")
			}
		} else if ch.SourceID != "" || ch.Title != "" {
			return errors.New("unexpected source mapping in native snapshot")
		}
		p.Files = append(p.Files, file)
		return nil
	}); err != nil {
		return err
	}
	if len(p.Files) == 0 {
		return errors.New("book package contains no chapters")
	}
	return nil
}

func validChapter(file File) bool {
	return len(file.Content) <= 512<<10 && !strings.ContainsRune(file.Content, 0)
}

func validID(id string) bool {
	return id != "" && len(id) <= 200 && !strings.ContainsFunc(id, func(r rune) bool { return !(unicode.IsLetter(r) || unicode.IsDigit(r) || r == '-' || r == '_') })
}

func (p *Package) library(raw, highlights oldjson.RawMessage) error {
	categories := lore.DefaultCategories()
	ids := map[string]platform.LibraryItem{}
	names := map[string]bool{}
	if err := array(raw, 50000, func(w platform.LibraryWrite) error {
		item := w.Item
		key := lore.NameKey(item.Name)
		if w.SourceHash != p.SourceHash || w.BaseRevision != "" || item.UpdatedAt != "" || item.Image != nil ||
			!validID(item.ID) || !lore.HasCategory(categories, item.Type) || key == "" || strings.Contains(item.Name, "[[") || strings.Contains(item.Name, "]]") ||
			names[key] || ids[item.ID].ID != "" || len(item.Content) > platform.MaxLibraryItemBytes || strings.TrimSpace(item.Content) == "" {
			return errors.New("invalid or conflicting native library entry")
		}
		ids[item.ID] = item
		names[key] = true
		p.Items = append(p.Items, w)
		return nil
	}); err != nil {
		return err
	}
	return array(highlights, 12, func(h Highlight) error {
		item, ok := ids[h.ID]
		if !ok || h.Kind != item.Type || h.Name != item.Name || len(h.Summary) > 16384 {
			return errors.New("invalid native highlight")
		}
		delete(ids, h.ID)
		p.Highlights = append(p.Highlights, h)
		return nil
	})
}

// A snapshot is authoritative, including author edits. Its arrays are stored
// in the same order as JSON.stringify in the native export. Preserve their
// original field order instead of reserializing Go structs for the digest.
func (p *Package) checkSnapshot(copy *snapshot) error {
	if copy.Version != 1 || copy.SourceHash != p.SourceHash || copy.Layout != p.Structure {
		return errors.New("native snapshot metadata mismatch")
	}
	var compact bytes.Buffer
	fmt.Fprintf(&compact, `["%s","%s",`, copy.SourceHash, copy.Layout)
	if err := oldjson.Compact(&compact, copy.Files); err != nil {
		return err
	}
	compact.WriteByte(',')
	if err := oldjson.Compact(&compact, copy.Items); err != nil {
		return err
	}
	compact.WriteByte(']')
	digest := sha256.Sum256(compact.Bytes())
	if hex.EncodeToString(digest[:]) != copy.Digest {
		return errors.New("native snapshot checksum mismatch")
	}
	n := 0
	if err := array(copy.Files, len(p.Files), func(f File) error {
		if f.Path != p.Files[n].Path || !validChapter(f) {
			return errors.New("native snapshot chapter mismatch")
		}
		p.Files[n] = f
		n++
		return nil
	}); err != nil {
		return err
	}
	if n != len(p.Files) {
		return errors.New("missing snapshot chapters")
	}
	n = 0
	if err := array(copy.Items, len(p.Items), func(item platform.LibraryItem) error {
		if !reflect.DeepEqual(item, p.Items[n].Item) {
			return errors.New("native snapshot entry mismatch")
		}
		n++
		return nil
	}); err != nil {
		return err
	}
	if n != len(p.Items) {
		return errors.New("missing snapshot entries")
	}
	return nil
}
