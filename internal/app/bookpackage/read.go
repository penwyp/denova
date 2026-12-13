// Package bookpackage validates portable data-only book archives before any
// project or extension state is touched. Package code comes from the host.
package bookpackage

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"path"
	"slices"
	"strings"
	"unicode/utf8"

	"denova/internal/book"
	"denova/internal/platform"
	"denova/internal/portablepath"
	"github.com/Masterminds/semver/v3"
)

const (
	MaxBytes           = 64 << 20
	maxReferences      = 4096
	maxReferenceBytes  = 4 << 20
	maxReferencesBytes = 64 << 20
	maxManifestBytes   = 1 << 20
	maxProjectionBytes = 32 << 20
)

type File struct {
	Path    string `json:"path"`
	Content string `json:"content"`
}

type Highlight struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"`
	Name    string `json:"name"`
	Summary string `json:"summary"`
}

// Package is an in-memory plan input. Files and Resources contain only
// validated relative paths under chapters/ and references/ respectively.
type Package struct {
	ResourceVersion, ResourceHash string
	Workspace                     []byte
	Title, Author, Description    string
	PluginVersion, SourceHash     string
	Structure                     book.ChapterStructure
	Files, Resources              []File
	Items                         []platform.LibraryWrite
	Highlights                    []Highlight
}

type manifest struct {
	ResourceVersion string                `json:"resourceVersion,omitempty"`
	Format          string                `json:"format"`
	Version         int                   `json:"version"`
	PluginVersion   string                `json:"pluginVersion"`
	SourceHash      string                `json:"sourceHash"`
	Title           string                `json:"title"`
	Author          string                `json:"author"`
	Description     string                `json:"description"`
	Structure       book.ChapterStructure `json:"structure"`
	SHA256          map[string]string     `json:"sha256"`
}

// Read never extracts archive members or executes scripts. Check every entry
// against the manifest, including optional reference documents, before use.
func Read(data []byte) (*Package, error) {
	files, err := unpack(data)
	if err != nil {
		return nil, err
	}
	var m manifest
	if err := json.Unmarshal(files["manifest.json"], &m, json.RejectUnknownMembers(true)); err != nil {
		return nil, fmt.Errorf("invalid book manifest: %w", err)
	}
	delete(files, "manifest.json")
	if m.Format != "denova/book-package" || m.Version != 1 || !m.Structure.Valid() ||
		strings.TrimSpace(m.Title) == "" || strings.TrimSpace(m.Description) == "" ||
		len(m.SourceHash) != 64 || len(files) != len(m.SHA256) {
		return nil, errors.New("invalid book manifest")
	}
	if _, err := semver.StrictNewVersion(m.PluginVersion); err != nil {
		return nil, errors.New("invalid plugin version")
	}
	if m.ResourceVersion == "" {
		m.ResourceVersion = "1.0.0"
	}
	if _, err := semver.StrictNewVersion(m.ResourceVersion); err != nil {
		return nil, errors.New("invalid resource version")
	}
	canonical, err := json.Marshal(m.SHA256, json.Deterministic(true))
	if err != nil {
		return nil, err
	}
	resourceHash := sha256.Sum256(canonical)
	p := &Package{ResourceVersion: m.ResourceVersion, ResourceHash: hex.EncodeToString(resourceHash[:]),
		Workspace: files["workspace.json"], Title: m.Title, Author: m.Author, Description: m.Description,
		PluginVersion: m.PluginVersion, SourceHash: m.SourceHash, Structure: m.Structure,
	}
	for name, body := range files {
		sum := sha256.Sum256(body)
		if m.SHA256[name] != hex.EncodeToString(sum[:]) {
			return nil, errors.New("book package checksum mismatch")
		}
		if strings.HasPrefix(name, "references/") {
			p.Resources = append(p.Resources, File{Path: name, Content: string(body)})
		}
	}
	// Keep receipts stable regardless of ZIP entry order or map iteration.
	slices.SortFunc(p.Resources, func(a, b File) int { return strings.Compare(a.Path, b.Path) })
	if err := p.project(files["projection.json"]); err != nil {
		return nil, err
	}
	return p, nil
}

// pathSet checks implicit directory names as well as leaf collisions. A
// single file must never become a directory or alias on a different OS.
type pathSet map[string]string

func (seen pathSet) add(name string) error {
	if portablepath.Validate(name) != nil || strings.HasPrefix(name, ".") || strings.Contains(name, "/.") || strings.Count(name, "/") > 16 {
		return errors.New("invalid book package path")
	}
	// Imported text must not become directory-specific Agent instructions.
	switch portablepath.FoldKey(path.Base(name)) {
	case "agents.md", "agents.override.md", "claude.md", "gemini.md":
		return errors.New("agent instruction file cannot be a book document")
	}
	for cursor := name; cursor != "."; cursor = path.Dir(cursor) {
		key := portablepath.FoldKey(cursor)
		// Mark directories separately to reject a reference whose parent is
		// itself an imported file, irrespective of insertion order.
		value := cursor
		if cursor != name {
			value += "/"
		}
		if prior, ok := seen[key]; ok {
			if cursor == name || prior != value {
				return errors.New("duplicate or conflicting book path")
			}
			break
		}
		seen[key] = value
	}
	return nil
}

func unpack(data []byte) (map[string][]byte, error) {
	if len(data) > MaxBytes {
		return nil, errors.New("book archive too large")
	}
	z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil || len(z.File) < 3 || len(z.File) > maxReferences+3 {
		return nil, errors.New("invalid book archive")
	}
	files := make(map[string][]byte, len(z.File))
	paths := pathSet{}
	remaining := uint64(maxReferencesBytes)
	for _, entry := range z.File {
		if !entry.Mode().IsRegular() || entry.Mode().Perm()&0111 != 0 || entry.Flags&1 != 0 || entry.NonUTF8 {
			return nil, errors.New("invalid book archive member")
		}
		if err := paths.add(entry.Name); err != nil {
			return nil, err
		}
		var limit uint64
		switch entry.Name {
		case "manifest.json":
			limit = maxManifestBytes
		case "workspace.json":
			limit = MaxBytes
		case "projection.json":
			limit = maxProjectionBytes
		default:
			ext := strings.ToLower(path.Ext(entry.Name))
			if !strings.HasPrefix(entry.Name, "references/") || (ext != ".md" && ext != ".tsv") {
				return nil, errors.New("unexpected book archive member")
			}
			limit = min(remaining, maxReferenceBytes)
			if entry.UncompressedSize64 <= remaining {
				remaining -= entry.UncompressedSize64
			}
		}
		if entry.UncompressedSize64 > limit {
			return nil, errors.New("book archive entry exceeds limit")
		}
		stream, err := entry.Open()
		if err != nil {
			return nil, err
		}
		body, err := io.ReadAll(io.LimitReader(stream, int64(entry.UncompressedSize64)+1))
		_ = stream.Close()
		if err != nil || uint64(len(body)) != entry.UncompressedSize64 || !utf8.Valid(body) || bytes.IndexByte(body, 0) >= 0 {
			return nil, errors.New("invalid book archive text")
		}
		files[entry.Name] = body
	}
	return files, nil
}
