package continuation

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"

	"denova/internal/app/serialstore"
	"denova/internal/portablepath"
	"denova/internal/revisionfile"
)

// Sync can be replayed on an older imported project. The app holds a project
// operation lease and serializes this with imports. All visible files still
// use their individual editor revisions to protect against concurrent saves.
func Sync(ctx context.Context, id, workspace, root, locale string) (*Status, bool, error) {
	s, err := capture(ctx, id, workspace, root)
	if err != nil || s == nil {
		return nil, false, err
	}
	if len(s.recent) == 0 {
		return &s.Status, false, nil
	}
	if s.Status.Status == "ready" {
		return s.command(locale), false, nil
	}
	e, err := serialstore.LoadEvidence(ctx, root)
	if err != nil {
		return nil, false, err
	}
	if e == nil || e.Revision != s.studio {
		return nil, false, ErrChanged
	}
	zh := hasHan(e.Title) || hasHan(s.recent[0].tail)
	// Keep the document language stable when the display locale changes.
	if s.before.Exists {
		zh = s.prior.Chinese
	}
	docs := s.render(e, language(zh))
	next := baseline{
		Version: 1, Project: id, Source: s.stamp, Chinese: zh,
		Cards: s.Cards, Decisions: s.Decisions, Proposals: s.Proposals,
		Managed: map[string]string{}, Observed: map[string]string{},
	}
	for p, f := range s.docs {
		next.Observed[p] = f.revision
	}
	changed := false
	for _, path := range []string{progress, characters, outline, decisions, group, guide} {
		desired, ok := docs[path]
		current := s.docs[path]
		ours := current.revision == s.prior.Managed[path]
		if !ok {
			// Retain earlier candidate groups as historical material if the book moves on.
			if ours {
				next.Managed[path] = current.revision
			}
			continue
		}
		if current.revision != revisionfile.MissingRevision && !ours {
			continue
		}
		if current.text != desired {
			if ours {
				if err := s.backup(ctx, current); err != nil {
					return nil, changed, err
				}
			}
			result, err := s.fs.SaveFile(ctx, path, desired, current.revision)
			if err != nil {
				return nil, changed, err
			}
			next.Observed[path] = result.Revision
			changed = changed || result.Changed
		}
		next.Managed[path] = next.Observed[path]
	}
	raw, err := json.Marshal(next)
	if err != nil {
		return nil, changed, err
	}
	if _, err := revisionfile.ReplaceIfRevision(ctx, filepath.Join(root, manifest), s.before.Revision, raw, revisionfile.Options{FileMode: 0600, DirectoryMode: 0700}); err != nil {
		return nil, changed, err
	}
	verified, err := capture(ctx, id, workspace, root)
	if err != nil {
		return nil, changed, err
	}
	if verified == nil || verified.Status.Status != "ready" || !bytes.Equal(raw, verified.before.Content) {
		return nil, changed, ErrChanged
	}
	return verified.command(locale), changed, nil
}

// A content-addressed backup preserves the previous generated state, even
// when a project has no automatic version schedule.
func (s *snapshot) backup(ctx context.Context, f document) error {
	rel := "backups/continuation/" + strings.TrimPrefix(f.revision, "sha256:") + ".md"
	if err := portablepath.CheckPath(s.root, rel); err != nil {
		return err
	}
	p := filepath.Join(s.root, filepath.FromSlash(rel))
	_, err := revisionfile.ReplaceIfRevision(ctx, p, revisionfile.MissingRevision, []byte(f.text), revisionfile.Options{FileMode: 0600, DirectoryMode: 0700})
	if errors.Is(err, revisionfile.ErrRevisionConflict) {
		old, readErr := revisionfile.Read(ctx, p)
		if readErr == nil && old.Revision == f.revision {
			return nil
		}
	}
	return err
}

func (s *snapshot) command(locale string) *Status {
	s.Revision = s.before.Revision
	zh := s.prior.Chinese
	if locale != "" {
		zh = strings.HasPrefix(locale, "zh")
	}
	s.Prompt = language(zh).pick("请结合最新正文和续写交接资料，给我三套未来十章的续写方案并推荐一套。列出需要我裁定的事项，只在对话中回答，先不写正文或修改项目。", "Use the saved manuscript and continuation handoff to propose three different routes for the next ten chapters. Recommend one and flag decisions for me. Reply in chat only, without drafting prose or changing the project.")
	return &s.Status
}
