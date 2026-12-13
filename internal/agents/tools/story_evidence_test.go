package tools

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"denova/config"
	"denova/internal/app/serialstore"
	agentschema "github.com/alfredxw/denova/agent/schema"
	agenttool "github.com/alfredxw/denova/agent/tool"
)

func storyEvidenceFixture(t *testing.T, root, status string) {
	t.Helper()
	source := "Platform\r\nA late arrival.\r\n\r\nAn announcement.\nTrain\nSilence.\n"
	workspace := fmt.Appendf(nil, `{
		"format":"serial-studio/workspace","version":1,"title":"Station","author":"Example",
		"plan":"Private draft","sourceHash":"%x","sections":[
			{"id":"C1","title":"Platform","arc":"","start":1,"text":"Platform\r\nA late arrival.\r\n\r\nAn announcement.\n"},
			{"id":"E1","title":"Train","arc":"","start":5,"text":"Train\nSilence.\n"}],
		"cards":[
			{"id":"arrival","kind":"handoff","title":"Wait","body":"The gate is closed.","tags":["morning"],"refs":[{"s":"C1","l":2}]},
			{"id":"scene","kind":"task","title":"Crowd","body":"Passengers leave.","tags":["gate"],"refs":[{"s":"C1","l":4}]},
			{"id":"signal","kind":"parallel","title":"Signal","body":"Air horn vs. silence.","tags":[],"refs":[{"s":"C1","l":4},{"s":"E1","l":6}]},
			{"id":"hidden","kind":"identity","title":"Secret","body":"Removed content","tags":[],"refs":[]}],
		"reviews":{"arrival":{"state":"%s","note":"Private note","body":"Correction."},"hidden":{"state":"rejected","note":"Private"}}}`, sha256.Sum256([]byte(source)), status)
	p, err := serialstore.Prepare(root, workspace)
	if err != nil {
		t.Fatal(err)
	}
	p.Receipt("chapters", 1, 0, 0)
	if err := p.Save(t.Context(), root); err != nil {
		t.Fatal(err)
	}
}

func findEvidenceTool(t *testing.T, factory Factory, settings config.ResolvedAgentToolSettings) agenttool.Tool {
	t.Helper()
	defs, err := factory(settings)
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidateAgainstManifest(t.Context(), defs, config.ResolveAgentToolManifestForGOOS(settings, config.AgentKindIDE, "")); err != nil {
		t.Fatal(err)
	}
	for _, d := range defs {
		info, err := d.Tool.Info(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if info.Name == "query_story_evidence" {
			if d.Descriptor.MutationScope != agenttool.ToolMutationNone || d.Descriptor.Recovery != agenttool.ToolRecoveryReadOnly {
				t.Fatal("evidence lookup must be read-only")
			}
			return d.Tool
		}
	}
	return nil
}

func TestStoryEvidenceAccessAndReviewBoundaries(t *testing.T) {
	cfg := &config.Config{Workspace: t.TempDir(), ProjectStoreDir: t.TempDir()}
	catalog := NewCatalog(cfg, nil, RuntimeExecutables{})
	settings := config.ResolvedAgentToolSettings{config.AgentToolLoreRead: true, config.AgentToolFilesystemRead: true}
	if findEvidenceTool(t, catalog.IDE(), settings) != nil {
		t.Fatal("unimported project exposes evidence")
	}
	storyEvidenceFixture(t, cfg.ProjectStoreDir, "pending")
	for _, factory := range []Factory{catalog.Lore(false), catalog.InteractiveStory(InteractiveContext{})} {
		if findEvidenceTool(t, factory, settings) != nil {
			t.Fatal("non-writing context exposes evidence")
		}
	}
	for _, capability := range []string{config.AgentToolLoreRead, config.AgentToolFilesystemRead} {
		if findEvidenceTool(t, catalog.IDE(), config.ResolvedAgentToolSettings{capability: true}) != nil {
			t.Fatal("missing capability check")
		}
	}
	query := findEvidenceTool(t, catalog.IDE(), settings)
	if query == nil {
		t.Fatal("no tool for imported workspace")
	}
	run := func(input string, expected ...string) {
		t.Helper()
		r, err := query.Run(t.Context(), input)
		if err != nil || r.Status != agentschema.ToolResultSuccess || !json.Valid([]byte(r.ModelContent)) {
			t.Fatalf("query %s: %v %s", input, err, r.ModelContent)
		}
		for _, s := range expected {
			if !strings.Contains(r.ModelContent, s) {
				t.Fatalf("missing %s in %s", s, r.ModelContent)
			}
		}
		for _, s := range []string{"Removed content", "Secret", "Private", "Correction.", cfg.ProjectStoreDir} {
			if strings.Contains(r.ModelContent, s) {
				t.Fatalf("leaked %s", s)
			}
		}
	}
	run(`{}`, `"sections":2`, `"pending":3`, `"rejected":1`)
	run(`{"keywords":["GATE"],"limit":1}`, `"total":2`, `"next_offset":1`, `"state":"pending"`, `"The gate is closed."`)
	run(`{"keywords":["gate"],"offset":1}`, `"next_offset":null`, `"role":"proposal"`)
	run(`{"kind":"parallel","section":"E1"}`, `"role":"discrepancy"`, `"s":"E1","l":6`)
	run(`{"id":"hidden"}`, `"total":0`)
	run(`{"section":"C1","line":3,"radius":1}`, `"line":3,"text":""`, `"line":2,"text":"A late arrival."`, `"line":4,"text":"An announcement."`)
	run(`{"line":6}`, `"section":"E1"`, `"text":"Silence."`)
	for _, in := range []string{`{"section":"C1","line":6}`, `{"id":"x","line":2}`, `{"radius":1}`, `{"line":9999}`, `{"offset":-1}`, `{"keywords":[""]}`} {
		r, err := query.Run(t.Context(), in)
		if err == nil && r.Status == agentschema.ToolResultSuccess {
			t.Errorf("invalid query accepted: %s", in)
		}
	}
}

func TestStoryEvidenceRefreshAndPinning(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "store")
	storyEvidenceFixture(t, root, "pending")
	tool, err := newStoryEvidenceTool(root, 4096)
	if err != nil {
		t.Fatal(err)
	}
	initial, err := tool.Tool.Run(t.Context(), `{"id":"arrival"}`)
	if err != nil || !strings.Contains(initial.ModelContent, "The gate is closed.") {
		t.Fatalf("initial: %s, %v", initial.ModelContent, err)
	}
	var first struct{ Revision string }
	if json.Unmarshal([]byte(initial.ModelContent), &first) != nil || first.Revision == "" {
		t.Fatal("missing revision")
	}
	if err := os.Rename(root, filepath.Join(parent, "old")); err != nil {
		t.Fatal(err)
	}
	if got, err := tool.Tool.Run(t.Context(), `{"id":"arrival"}`); err == nil && got.Status == agentschema.ToolResultSuccess {
		t.Fatal("old cached workspace remained visible")
	}
	storyEvidenceFixture(t, root, "approved")
	if got, err := tool.Tool.Run(t.Context(), fmt.Sprintf(`{"id":"arrival","revision":%q}`, first.Revision)); err == nil && got.Status == agentschema.ToolResultSuccess {
		t.Fatal("stale revision accepted")
	}
	got, err := tool.Tool.Run(t.Context(), `{"id":"arrival"}`)
	if err != nil || !strings.Contains(got.ModelContent, "Correction.") || strings.Contains(got.ModelContent, "Private note") {
		t.Fatalf("approved body: %v %s", err, got.ModelContent)
	}
}

func TestStoryEvidencePagesAreComplete(t *testing.T) {
	cards := []serialstore.EvidenceCard{}
	for i := range 3 {
		cards = append(cards, serialstore.EvidenceCard{ID: fmt.Sprint(i), Kind: "handoff", Title: "Arrival", Body: strings.Repeat("灯", 100), State: "pending"})
	}
	cards[1].Body = strings.Repeat("灯", 2000)
	q := storyEvidenceQuery{Kind: "handoff", Limit: 10}
	for i := range 3 {
		text, err := q.render(t.Context(), &serialstore.Evidence{Cards: cards}, 1024)
		if err != nil || len(text) > 1024 || !json.Valid([]byte(text)) || !strings.Contains(text, fmt.Sprintf(`"id":"%d"`, i)) {
			t.Fatalf("page %d: %s %v", i, text, err)
		}
		if i < 2 && !strings.Contains(text, fmt.Sprintf(`"next_offset":%d`, i+1)) {
			t.Fatalf("did not return contiguous page: %s", text)
		}
		if i == 1 && (!strings.Contains(text, "omitted") || strings.Contains(text, "灯")) {
			t.Fatalf("partial evidence treated as complete: %s", text)
		}
		q.Offset++
	}
}
