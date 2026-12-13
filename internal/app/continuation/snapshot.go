// Package continuation derives bounded writing state from the saved manuscript
// and the reviewed Studio source, without editing either of them.
package continuation

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"denova/internal/app/serialstore"
	"denova/internal/book"
	"denova/internal/book/lore"
	"denova/internal/portablepath"
	"denova/internal/revisionfile"
	workspacefs "denova/internal/workspace/fs"
)

const (
	outline    = "setting/outline.md"
	progress   = "setting/progress.md"
	characters = "setting/character-states.md"
	decisions  = "setting/continuation-decisions.md"
	guide      = "references/continuation.md"
	group      = "setting/chapter-groups/group01-continuation.md"
	manifest   = "continuation.json"
	// The default handoff reads a rolling ten-chapter run plus its lead-in.
	recentLimit = 11
)

var ErrChanged = errors.New("continuation sources changed, refresh the handoff")

// Status is the writing panel projection. A read never issues a command token.
type Status struct {
	Chapter   string   `json:"chapter"`
	Path      string   `json:"path"`
	Next      int      `json:"next"`
	Volumes   int      `json:"volumes"`
	Chapters  int      `json:"chapters"`
	Enabled   int      `json:"enabled"`
	Stored    int      `json:"stored"`
	Cards     int      `json:"cards"`
	Decisions int      `json:"decisions"`
	Proposals int      `json:"proposals"`
	Documents []string `json:"documents"`
	Preserved []string `json:"preserved"`
	Status    string   `json:"status"`
	Prompt    string   `json:"prompt,omitempty"`
	Revision  string   `json:"revision,omitempty"`
}

// The private manifest has no book text or absolute paths. Managed records
// only revisions written by us. A retained author file never becomes ours.
type baseline struct {
	Version                     int
	Project                     string
	Source                      string
	Managed                     map[string]string
	Observed                    map[string]string
	Cards, Decisions, Proposals int
	Chinese                     bool
}

type document struct{ text, revision string }
type scene struct {
	book.ChapterSummary
	tail, revision string
}
type snapshot struct {
	Status
	fs                           *workspacefs.Service
	root, project, stamp, studio string
	before                       revisionfile.Snapshot
	prior                        baseline
	docs                         map[string]document
	recent                       []scene
	plans                        []string
}

func (s *snapshot) read(path string) (document, error) {
	text, rev, err := s.fs.ReadFile(path)
	var missing *workspacefs.Error
	if errors.As(err, &missing) && missing.Code == workspacefs.ErrorCodeNotFound {
		return document{"", revisionfile.MissingRevision}, nil
	}
	return document{text, rev}, err
}

func visibleLine(line string) string {
	return strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(line), "\ufeff#"))
}

// Suppress only recognizable boilerplate in the excerpt. The original file
// and its line numbering are deliberately left alone.
var promo = regexp.MustCompile("(?i)(请下载.{0,10}(app|客户端)|下载.{0,8}app.{0,12}(免费|阅读)|本章未完[，,。].*下一页|最新网址[：:]|手机用户请浏览)")
var heading = regexp.MustCompile("(?i)^(第[零〇一二三四五六七八九十百千万两0-9]+[章回节]|chapter +[0-9]+)([ 　:：.、-]+|$)")

func ending(text, title string) string {
	parts := strings.Split(strings.ReplaceAll(text, "\r", "\n"), "\n")
	var lines []string
	for _, line := range parts {
		t := visibleLine(line)
		if t == "" || t == "（未完待续）" || t == "(未完待续)" || t == "未完待续" || t == "(本章完)" || t == "（本章完）" || strings.EqualFold(t, "to be continued") {
			continue
		}
		if len(lines) == 0 && (t == title || strings.HasPrefix(strings.TrimSpace(line), "# ") || len(t) < 240 && heading.MatchString(t)) {
			continue
		}
		if i := promo.FindStringIndex(t); i != nil {
			t = strings.TrimSpace(t[:i[0]])
		}
		if t != "" {
			lines = append(lines, t)
		}
	}
	raw := strings.Join(lines, "\n")
	if utf8.RuneCountInString(raw) > 720 {
		r := []rune(raw)
		raw = "…" + string(r[len(r)-720:])
	}
	return raw
}

func capture(ctx context.Context, id, workspace, root string) (*snapshot, error) {
	studio, err := serialstore.EvidenceRevision(root)
	if err != nil || studio == "" {
		return nil, err
	}
	if err := portablepath.CheckPath(root, manifest); err != nil {
		return nil, err
	}
	before, err := revisionfile.Read(ctx, filepath.Join(root, manifest))
	if err != nil {
		return nil, err
	}
	fs, err := workspacefs.ForWorkspaceAt(workspace, root)
	if err != nil {
		return nil, err
	}
	s := &snapshot{studio: studio, fs: fs, project: id, root: root, docs: map[string]document{}, before: before}
	if before.Exists {
		if err := json.Unmarshal(before.Content, &s.prior); err != nil || s.prior.Project != id || s.prior.Version != 1 {
			return nil, ErrChanged
		}
	}
	s.Cards, s.Decisions, s.Proposals = s.prior.Cards, s.prior.Decisions, s.prior.Proposals
	s.Documents, s.Preserved = []string{}, []string{}
	var summary book.WorkspaceSummary
	err = fs.WithReadLock(ctx, func() error {
		var err error
		summary, err = book.NewService(workspace).Summary()
		return err
	})
	if err != nil {
		return nil, err
	}
	if summary.Incomplete {
		return nil, ErrChanged
	}
	items, err := lore.NewStore(workspace).ListAll()
	if err != nil {
		return nil, err
	}
	h := sha256.New()
	enc := json.NewEncoder(h)
	_ = enc.Encode([]string{id, studio, string(summary.Structure)})
	s.Stored = len(items)
	for _, item := range items {
		if item.Enabled {
			s.Enabled++
		}
		_ = enc.Encode([]any{item.ID, item.Enabled, item.UpdatedAt})
	}
	s.Chapters = len(summary.Chapters)
	volumes := map[string]bool{}
	for _, ch := range summary.Chapters {
		if ch.VolumePath != "" {
			volumes[ch.VolumePath] = true
		}
		_ = enc.Encode([]any{ch.Path, ch.Words, ch.UpdatedAt})
	}
	s.Volumes = len(volumes)
	for i := len(summary.Chapters) - 1; i >= 0 && len(s.recent) < recentLimit; i-- {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		ch := summary.Chapters[i]
		if ch.Words == 0 {
			continue
		}
		f, err := s.read(ch.Path)
		if err != nil {
			return nil, err
		}
		if f.revision == revisionfile.MissingRevision {
			return nil, ErrChanged
		}
		_ = enc.Encode(f.revision)
		if tail := ending(f.text, ch.DisplayTitle); tail != "" {
			s.recent = append(s.recent, scene{ch, tail, f.revision})
		}
	}
	s.stamp = fmt.Sprintf("%x", h.Sum(nil))
	if len(s.recent) == 0 {
		s.Status.Status = "empty"
		return s, nil
	}
	ch := s.recent[0]
	s.Chapter, s.Path = ch.DisplayTitle, ch.Path
	if ch.Index > 0 && summary.Structure != book.StructureSections && ch.Index < 99999 {
		s.Next = ch.Index + 1
	}
	s.Status.Status = "ready"
	if !before.Exists {
		s.Status.Status = "missing"
	} else if s.stamp != s.prior.Source {
		s.Status.Status = "stale"
	}
	paths := []string{guide, decisions, progress, characters, outline, group}
	for _, plan := range summary.ChapterPlans {
		if plan.Path != group {
			s.plans = append(s.plans, plan.Path)
		}
	}
	if len(s.plans) > 2 {
		s.plans = s.plans[len(s.plans)-2:]
	}
	paths = append(paths, s.plans...)
	for _, p := range paths {
		f, err := s.read(p)
		if err != nil {
			return nil, err
		}
		s.docs[p] = f
		if f.revision != revisionfile.MissingRevision {
			s.Documents = append(s.Documents, p)
			if s.prior.Managed[p] != f.revision && !slices.Contains(s.plans, p) {
				s.Preserved = append(s.Preserved, p)
			}
		}
	}
	if before.Exists && !equalRevisions(s.docs, s.prior.Observed) {
		s.Status.Status = "stale"
	}
	return s, nil
}

func equalRevisions(docs map[string]document, observed map[string]string) bool {
	if len(observed) != len(docs) {
		return false
	}
	for name, f := range docs {
		if f.revision != observed[name] {
			return false
		}
	}
	return true
}

// Inspect works for previously imported projects without mutating the project
// or decompressing the card store on every visit to the writing panel.
func Inspect(ctx context.Context, id, workspace, root string) (*Status, error) {
	s, err := capture(ctx, id, workspace, root)
	if err != nil || s == nil {
		return nil, err
	}
	return &s.Status, nil
}

func hasHan(s string) bool {
	return strings.IndexFunc(s, func(r rune) bool { return unicode.Is(unicode.Han, r) }) >= 0
}
