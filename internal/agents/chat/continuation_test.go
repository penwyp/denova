package chat

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"denova/config"
	agentcontext "denova/internal/agents/context"
	"denova/internal/agents/prompts"
	agentrun "denova/internal/agents/run"
	agenttoolruntime "denova/internal/agents/toolruntime"
	producttools "denova/internal/agents/tools"

	agentmiddleware "github.com/alfredxw/denova/agent/engine/middleware"
	agentschema "github.com/alfredxw/denova/agent/schema"
	agenttool "github.com/alfredxw/denova/agent/tool"
)

func TestContinuationEvidenceOnlyInCurrentModelTurn(t *testing.T) {
	var req ChatRequest
	if err := json.Unmarshal([]byte(`{"message":"Inspect the latest chapter.","ide_context":{"continuation_revision":"revision-only"},"continuation_evidence":"spoof","ContinuationEvidence":"spoof"}`), &req); err != nil {
		t.Fatal(err)
	}
	if req.ContinuationEvidence != "" || req.IDEContext.ContinuationRevision != "revision-only" {
		t.Fatal("caller supplied evidence or lost the revision")
	}
	req.ContinuationEvidence = "Verified excerpt #23."
	projection, assembled := assembleTurnForTest(t, req, nil, nil, agentcontext.DefaultBudget())
	body := finalAssembledUserMessage(t, assembled)
	if projection.OriginalMessage != req.Message || strings.Count(body, req.Message) != 1 || strings.Count(body, req.ContinuationEvidence) != 1 || strings.Contains(body, req.IDEContext.ContinuationRevision) || strings.Contains(body, "Plan Mode") {
		t.Fatalf("unexpected handoff rendering: %q", body)
	}
	req.IDEContext.ContinuationRevision = ""
	_, next := assembleTurnForTest(t, req, nil, nil, agentcontext.DefaultBudget())
	if strings.Contains(finalAssembledUserMessage(t, next), req.ContinuationEvidence) {
		t.Fatal("stale evidence leaked into another turn")
	}
}

func TestContinuationRejectsMissingOrTruncatedProjection(t *testing.T) {
	for _, test := range []struct {
		name     string
		evidence string
		limit    int
	}{
		{"unresolved", "", 0}, {"too_large", strings.Repeat("a", ContinuationEvidenceMaxBytes+1), 0}, {"model_budget", strings.Repeat("a", 1024), 128},
	} {
		t.Run(test.name, func(t *testing.T) {
			req := ChatRequest{Message: "Review handoff", IDEContext: prompts.IDEContextRef{ContinuationRevision: "revision"}, ContinuationEvidence: test.evidence}
			_, err := prepareTurnContext(t.Context(), turnContextPreparationInput{
				Conversation: pureTurnTestConversation{budget: agentcontext.Budget{MaxFragmentBytes: test.limit}}, Request: req,
			})
			if err == nil {
				t.Fatal("incomplete handoff was sent to the model")
			}
		})
	}
}

func TestContinuationReadOnlyPolicyIsTurnScoped(t *testing.T) {
	req := ChatRequest{IDEContext: prompts.IDEContextRef{ContinuationRevision: "revision"}}
	read := producttools.BoundedReadDescriptor(agenttool.ToolSourceRead, config.AgentToolFilesystemRead)
	write := producttools.WorkspaceWriteDescriptor(agenttool.ToolSourceWrite, config.AgentToolWorkspaceWrite, agenttool.ToolRecoveryReconcilable)
	delegate := read
	delegate.Capability = config.AgentToolDelegation
	unrelated := read
	unrelated.Capability = config.AgentToolWebSearch
	reader, err := agenttool.InferTool("read", "Read book text", func(context.Context, struct{ Path string }) (string, error) {
		return "book", nil
	})
	if err != nil {
		t.Fatal(err)
	}
	run := &agentmiddleware.RunContext{Tools: []agenttool.ToolDefinition{{Tool: reader, Descriptor: read}, {Descriptor: write}, {Descriptor: delegate}, {Descriptor: unrelated}}}
	ctx, restricted, err := NewPublicHostMiddleware(req, agentrun.Options{}, nil).BeforeAgent(t.Context(), run)
	if err != nil || len(restricted.Tools) != 1 || restricted.Tools[0].Descriptor.Capability != config.AgentToolFilesystemRead {
		t.Fatalf("unexpected handoff tools: %v %v", restricted, err)
	}
	called := false
	guard := agenttoolruntime.NewOrchestratorMiddleware(agenttoolruntime.OrchestratorConfig{})
	wrapped, err := guard.WrapToolCall(t.Context(), func(context.Context, string, ...agenttool.ToolOption) (agentschema.ToolResult, error) {
		called = true
		return agentschema.TextToolResult("written"), nil
	}, &agentmiddleware.ToolContext{Name: "write", Definition: agenttool.ToolDefinitionSnapshot{Descriptor: write}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := wrapped(ctx, "{}"); err != nil || called {
		t.Fatalf("write was not blocked: called=%t err=%v", called, err)
	}
	_, next, err := NewPublicHostMiddleware(ChatRequest{}, agentrun.Options{}, nil).BeforeAgent(t.Context(), run)
	if err != nil || len(next.Tools) != 4 || len(run.Tools) != 4 {
		t.Fatalf("ordinary chat lost tools: %v", err)
	}
}
