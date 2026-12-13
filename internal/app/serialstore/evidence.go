package serialstore

import (
	"context"
	"encoding/json/v2"
	"sort"
	"strings"

	"denova/internal/revisionfile"
)

// Evidence is a validated source snapshot for bounded, read-only lookups.
// Only pass selected excerpts to a model. The original text and card content
// are untrusted book data. No draft, private review note or edition is exposed.
type Evidence struct {
	Title, Author, SourceHash, Plan, Revision string
	Sections                                  []EvidenceSection
	Cards                                     []EvidenceCard
}

// EvidenceSection retains the original bytes and inclusive global line span.
type EvidenceSection struct {
	ID, Title, Arc, Text string
	Start, End           int
}

// EvidenceCard uses the original record until an edit is approved. A rejected
// card retains its identity and anchors for accounting, never the rejected body.
type EvidenceCard struct {
	ID, Kind, Title, Body, State string
	Tags                         []string
	Refs                         []EvidenceRef
}

// EvidenceRef is a workspace-global line address, not a chapter-relative one.
type EvidenceRef struct {
	Section string `json:"s"`
	Line    int    `json:"l"`
}

// EvidenceChapter describes the imported order, not a claim that the native
// chapter is unedited. Consumers must compare it with the live manuscript.
type EvidenceChapter struct {
	SourceID, Title, Volume string
	Alternatives            []string
}

// HasEvidence is a discovery hint only. LoadEvidence verifies the full chain
// of source blocks and review documents before use.
func HasEvidence(storeRoot string) bool {
	file, err := read(storeRoot, headPath)
	return err == nil && file.Exists
}

// EvidenceRevision lets a project-scoped reader invalidate a previous
// snapshot when the plugin changes its content-addressed head or live plan.
// An absent workspace returns an empty revision, never a reusable cache key.
func EvidenceRevision(storeRoot string) (string, error) {
	state, err := evidenceState(storeRoot)
	return state.revision, err
}

type evidenceFiles struct {
	head, plan revisionfile.Snapshot
	revision   string
}

func evidenceState(root string) (evidenceFiles, error) {
	head, err := read(root, headPath)
	if err != nil || !head.Exists {
		return evidenceFiles{}, err
	}
	plan, err := read(root, "author-plan.json")
	if err != nil {
		return evidenceFiles{}, err
	}
	return evidenceFiles{head: head, plan: plan, revision: digest([]byte(head.Revision + "\n" + plan.Revision))}, nil
}

// LoadEvidence reads only the current validated snapshot. A missing workspace
// returns nil, nil. Never fall back to an earlier review overlay on corruption.
func LoadEvidence(ctx context.Context, storeRoot string) (*Evidence, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	state, err := evidenceState(storeRoot)
	if err != nil || !state.head.Exists {
		return nil, err
	}
	e := &Evidence{}
	current, err := loadCurrent(ctx, storeRoot, state.head.Content, func(c card) {
		e.Cards = append(e.Cards, EvidenceCard{
			ID: c.ID, Kind: c.Kind, Title: c.Title, Body: *c.Body,
			State: "pending", Tags: c.Tags, Refs: c.Refs,
		})
	})
	if err != nil {
		return nil, err
	}
	for i := range e.Cards {
		c := &e.Cards[i]
		raw := current.reviews[c.ID]
		if raw == nil {
			continue
		}
		var review struct {
			State string  `json:"state"`
			Body  *string `json:"body"`
		}
		if json.Unmarshal(raw, &review) != nil {
			return nil, ErrConflict
		}
		c.State = review.State
		if review.State == "approved" && review.Body != nil {
			c.Body = *review.Body
		} else if review.State == "rejected" {
			c.Body = ""
		}
	}
	w := current.book
	e.Title, e.Author, e.SourceHash, e.Plan = w.Title, *w.Author, w.SourceHash, *w.Plan
	e.Sections = make([]EvidenceSection, len(w.Sections))
	for i, s := range w.Sections {
		end := s.Start + lineCount(s.Text) - 1
		e.Sections[i] = EvidenceSection{ID: s.ID, Title: *s.Title, Arc: *s.Arc, Text: s.Text, Start: s.Start, End: end}
	}
	// A separately saved author plan, including an intentionally emptied one,
	// supersedes the imported plan. Do not read the private working document.
	if state.plan.Exists {
		var doc struct {
			Version int `json:"version"`
			Value   struct {
				Text *string `json:"text"`
			} `json:"value"`
		}
		if json.Unmarshal(state.plan.Content, &doc) != nil || doc.Version != 1 || doc.Value.Text == nil {
			return nil, ErrConflict
		}
		e.Plan = *doc.Value.Text
	}
	latest, err := EvidenceRevision(storeRoot)
	if err != nil {
		return nil, err
	}
	if latest != state.revision {
		return nil, ErrConflict
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	e.Revision = state.revision
	return e, nil
}

// Line checks both coordinates and strips only the line ending. In particular,
// an empty source line is distinguishable from a missing or mismatched anchor.
func (e *Evidence) Line(sectionID string, line int) (string, bool) {
	i := sort.Search(len(e.Sections), func(i int) bool { return e.Sections[i].End >= line })
	if i == len(e.Sections) {
		return "", false
	}
	s := e.Sections[i]
	if s.ID != sectionID || line < s.Start {
		return "", false
	}
	text := s.Text
	for n := s.Start; text != ""; n++ {
		first, rest := splitLine(text)
		if n == line {
			return first, true
		}
		text = rest
	}
	return "", false
}

func splitLine(s string) (string, string) {
	i := strings.IndexAny(s, "\r\n")
	if i < 0 {
		return s, ""
	}
	tail := s[i+1:]
	if s[i] == '\r' {
		tail = strings.TrimPrefix(tail, "\n")
	}
	return s[:i], tail
}
