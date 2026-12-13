package continuation

import (
	"strings"
	"testing"

	"denova/internal/app/bookpackage"
	"denova/internal/app/serialstore"
	"denova/internal/book"
	"denova/internal/revisionfile"
)

func TestEndingDoesNotAdvanceOnBoilerplate(t *testing.T) {
	for _, v := range []string{"# Arrival\n\n", "第十二章 夜班车\n（未完待续）", "Arrival\n请下载小说 app", "  \r\n"} {
		if got := ending(v, "Arrival"); got != "" {
			t.Errorf("unexpected prose %q", got)
		}
	}
	if got := ending("Arrival\n\nA clock stopped.\n（未完待续）", "Arrival"); got != "A clock stopped." {
		t.Fatal(got)
	}
}

func TestMappedHandoffDoesNotPromoteOrLeakProposals(t *testing.T) {
	e := &serialstore.Evidence{Title: "Night", Plan: "Late arrival ■", Sections: []serialstore.EvidenceSection{
		{ID: "C8", Title: "Train", Text: "Train\nLate.\n", Start: 1, End: 2},
		{ID: "E4", Title: "Arrival", Text: "Arrival\nThe clock stopped.\n（未完待续）\n", Start: 3, End: 5},
		{ID: "V1", Title: "Night", Text: "Arrival\n", Start: 6, End: 6},
		{ID: "F1", Title: "Notes", Text: "Not a chapter", Start: 7, End: 7},
	}, Cards: []card{
		{ID: "map", Kind: "contents", State: "pending", Body: "The clock stopped.", Refs: []serialstore.EvidenceRef{{Section: "E4", Line: 3}, {Section: "V1", Line: 6}, {Section: "C8", Line: 1}}},
		{ID: "variant", Kind: "parallel", State: "approved", Title: "Timing", Body: "Two editions", Refs: []serialstore.EvidenceRef{{Section: "E4", Line: 4}, {Section: "C8", Line: 2}}},
		{ID: "invisible", Kind: "handoff", State: "rejected", Title: "REJECTED"},
		{ID: "lead", Kind: "people", State: "pending", Title: "Visitor", Body: "Waiting", Refs: []serialstore.EvidenceRef{{Section: "C8", Line: 2}}},
		{ID: "scene", Kind: "task", State: "approved", Title: "Maybe", Body: "Depart tomorrow"},
	}}
	text := bookpackage.SourceMarkdown(e.Sections[1].Text, "Arrival", "Arrival")
	s := snapshot{recent: []scene{{ChapterSummary: book.ChapterSummary{Path: "chapters/ch00001-Arrival.md"}, revision: revisionfile.Revision([]byte(text)), tail: ending(text, "Arrival")}}}
	docs := s.render(e, false)
	if s.Decisions != 1 || s.Proposals != 1 || !strings.Contains(docs[progress], "E4:L4 ↔ C8:L1") || !strings.Contains(docs[characters], "Visitor") || !strings.Contains(docs[group], "Depart tomorrow") {
		t.Fatal(docs)
	}
	for path, body := range docs {
		if strings.Contains(body, "REJECTED") || (path != group && strings.Contains(body, "Depart tomorrow")) {
			t.Errorf("evidence leaked to %s", path)
		}
	}
	s.docs = map[string]document{decisions: {text: strings.ReplaceAll(docs[decisions], "[ ]", "[x]")}}
	if checked := s.render(e, false); s.Decisions != 1 || !strings.Contains(checked[guide], "Two editions") {
		t.Fatal("checking an unanswered question resolved its discrepancy")
	}
	s.docs = map[string]document{decisions: {text: docs[decisions] + "\n- [x] variant Follow the first source."}}
	s.recent[0].revision = revisionfile.Revision([]byte("An edited ending"))
	docs = s.render(e, false)
	if s.Decisions != 0 || strings.Contains(docs[guide], "Two editions") || docs[group] != "" || strings.Contains(docs[progress], "E4:L4") {
		t.Fatal("stale edition or plan reused")
	}
}

func TestLatestDecisionSurvivesLongChecklist(t *testing.T) {
	body := strings.Repeat("- [ ] route Question\n", 400) + "- [x] turn Take the ferry.\n"
	if got := decisionExcerpt(body); !strings.HasPrefix(got, "- [x] turn") || strings.Contains(got, "Question") {
		t.Fatal(got)
	}
}
