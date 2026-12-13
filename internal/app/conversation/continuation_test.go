package conversationapp

import (
	"errors"
	"strings"
	"testing"

	"denova/config"
	chat "denova/internal/agents/chat"
	"denova/internal/agents/conversationconfig"
	"denova/internal/agents/lifecycle"
	"denova/internal/agents/prompts"
	agentrun "denova/internal/agents/run"
	project "denova/internal/project"
)

func TestContinuationDurableInputKeepsRevisionOnly(t *testing.T) {
	req := chat.CaptureChatRequestCallerInput(chat.ChatRequest{Message: "Check chapter", CommandID: "test-hand-off", IDEContext: prompts.IDEContextRef{ContinuationRevision: "revision-one", OpenFiles: []string{"first.md"}}})
	req.ContinuationEvidence = "server-only text"
	req.IDEContext.OpenFiles[0] = "second.md"
	restored := chat.CallerView(req).Request()
	restored.IDEContext.OpenFiles[0] = "third.md"
	input, err := lifecycle.TurnInput(lifecycle.TurnStart, req, agentrun.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(input.HostData.Data), req.ContinuationEvidence) || input.Text != req.Message {
		t.Fatal("resolved evidence was written to durable input")
	}
	native, err := lifecycle.DecodeTurnHostData(input)
	if err != nil {
		t.Fatal(err)
	}
	next := native.ChatRequest()
	if next.IDEContext.ContinuationRevision != "revision-one" || len(next.IDEContext.OpenFiles) != 1 || next.IDEContext.OpenFiles[0] != "first.md" || next.ContinuationEvidence != "" || next.PlanMode {
		t.Fatalf("unexpected handoff identity after recovery: %+v", next)
	}
}

func TestContinuationRestrictedToNewNativeWritingTurns(t *testing.T) {
	for _, tc := range []struct {
		name        string
		projectType project.Type
		kind        string
		req         chat.ChatRequest
	}{
		{"general", project.TypeGeneral, config.AgentKindGeneral, chat.ChatRequest{}},
		{"other_agent", project.TypeBook, config.AgentKindGeneral, chat.ChatRequest{}},
		{"plan", project.TypeBook, config.AgentKindIDE, chat.ChatRequest{PlanMode: true}},
		{"review", project.TypeBook, config.AgentKindIDE, chat.ChatRequest{CommentIDs: []string{"id"}}},
		{"resume", project.TypeBook, config.AgentKindIDE, chat.ChatRequest{ResumeInterruptionID: "resume"}},
		{"page", project.TypeBook, config.AgentKindIDE, chat.ChatRequest{PageContext: &chat.PageContext{}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.req.IDEContext.ContinuationRevision = "revision"
			tc.req.ContinuationEvidence = "stale"
			_, got, err := Prepare(t.Context(), Runtime{ProjectType: tc.projectType, AgentKind: tc.kind}, tc.req)
			if err == nil || !strings.Contains(err.Error(), "invalid writing handoff") || got.ContinuationEvidence != "" {
				t.Fatalf("wrong handoff rejection: %v", err)
			}
		})
	}
	for _, capability := range []string{config.AgentToolFilesystemRead, config.AgentToolLoreRead, "external"} {
		t.Run(capability, func(t *testing.T) {
			runtime := Runtime{AgentKind: config.AgentKindIDE}
			if capability == "external" {
				runtime.Config.ActiveAgentRuntime = &config.RuntimeSelection{Kind: config.RuntimeCodex}
			} else {
				runtime.Config.AgentTools.IDE = config.AgentToolOverride{capability: false}
			}
			got, err := resolveContinuation(t.Context(), runtime, "revision")
			if !errors.Is(err, conversationconfig.ErrRuntimeCapabilityUnsupported) || got != "" {
				t.Fatalf("unexpected denied handoff: %v", err)
			}
		})
	}
}
