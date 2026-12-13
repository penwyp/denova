package toolruntime

import (
	"context"
	"encoding/json/v2"
	"fmt"
	"path"
	"strings"

	"denova/config"
	"denova/internal/portablepath"

	agentmiddleware "github.com/alfredxw/denova/agent/engine/middleware"
	agenttool "github.com/alfredxw/denova/agent/tool"
)

// ToolAccessMode is a turn-scoped restriction layered on top of the Agent's
// configured capabilities. Capability settings decide what an Agent may ever
// use; an access mode narrows that already-authorized surface for one run.
type ToolAccessMode string

const (
	ToolAccessModeDefault      ToolAccessMode = ""
	ToolAccessModePlanReadOnly ToolAccessMode = "plan_read_only"
	ToolAccessModeContinuation ToolAccessMode = "continuation_read_only"
)

type toolAccessModeContextKey struct{}

// ContextWithToolAccessMode binds one access policy to the current invocation.
// Child invocations inherit the value, so delegation cannot widen the root
// turn's authority.
func ContextWithToolAccessMode(ctx context.Context, mode ToolAccessMode) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	if mode == ToolAccessModeDefault {
		return ctx
	}
	return context.WithValue(ctx, toolAccessModeContextKey{}, mode)
}

func toolAccessModeFromContext(ctx context.Context) ToolAccessMode {
	if ctx == nil {
		return ToolAccessModeDefault
	}
	mode, _ := ctx.Value(toolAccessModeContextKey{}).(ToolAccessMode)
	return mode
}

// BeforeAgent removes disallowed definitions before the provider sees tool
// schemas. WrapToolCall applies the same policy again as a fail-closed defense.
func (m *OrchestratorMiddleware) BeforeAgent(
	ctx context.Context,
	run *agentmiddleware.RunContext,
) (context.Context, *agentmiddleware.RunContext, error) {
	return ctx, FilterToolsForAccessMode(ctx, run), nil
}

// FilterToolsForAccessMode also lets a late host middleware narrow the
// provider-visible definitions after the orchestrator has already run.
func FilterToolsForAccessMode(ctx context.Context, run *agentmiddleware.RunContext) *agentmiddleware.RunContext {
	mode := toolAccessModeFromContext(ctx)
	if run == nil || mode == ToolAccessModeDefault {
		return run
	}

	filtered := make([]agenttool.ToolDefinition, 0, len(run.Tools))
	for _, definition := range run.Tools {
		if !toolAllowedByAccessMode(mode, definition.Descriptor) {
			continue
		}
		if mode == ToolAccessModeContinuation && definition.Descriptor.Capability == config.AgentToolFilesystemRead {
			// An unrestricted recursive search could expose disabled Lore.
			if definition.Tool == nil {
				continue
			}
			info, err := definition.Tool.Info(ctx)
			if err != nil || info == nil || info.Name != "read" {
				continue
			}
		}
		filtered = append(filtered, definition)
	}
	next := *run
	next.Tools = filtered
	return &next
}

func toolAllowedByAccessMode(mode ToolAccessMode, descriptor agenttool.ToolDescriptor) bool {
	switch mode {
	case ToolAccessModeDefault:
		return true
	case ToolAccessModeContinuation:
		// This turn may inspect the book, never invoke unrelated providers,
		// schedule delegated work or change planning/session state.
		return descriptor.MutationScope == agenttool.ToolMutationNone &&
			(descriptor.Capability == config.AgentToolFilesystemRead || descriptor.Capability == config.AgentToolLoreRead)
	case ToolAccessModePlanReadOnly:
		if descriptor.MutationScope == agenttool.ToolMutationNone {
			return true
		}
		// Only planning controls may update session state. A scope-only rule
		// would accidentally admit game/domain commits if Plan Mode is reused by
		// another Agent kind in the future.
		if descriptor.MutationScope == agenttool.ToolMutationSession {
			switch descriptor.Capability {
			case config.AgentToolAsk, config.AgentToolTodo:
				return true
			}
		}
		return false
	default:
		return false
	}
}

func toolAccessModeBlockedMessage(mode ToolAccessMode, name string, descriptor agenttool.ToolDescriptor) string {
	if mode != ToolAccessModePlanReadOnly {
		return fmt.Sprintf(
			"[tool error] Runtime access mode %q blocked tool %q (capability %q, mutation scope %s).",
			mode, name, descriptor.Capability, descriptor.MutationScope,
		)
	}
	return fmt.Sprintf(
		"[tool error] Plan Mode is read-only and blocked tool %q (capability %q, mutation scope %s). Approve the plan or switch to Chat Mode before using it.",
		name, descriptor.Capability, descriptor.MutationScope,
	)
}

// Only portable book text is needed to verify a handoff. Avoid backing JSON,
// arbitrary local paths and URI adapters even if another turn enabled them.
func continuationReadAllowed(root, name, arguments string) bool {
	if name != "read" || root == "" {
		return false
	}
	var request struct {
		Path string `json:"path,case:ignore"`
	}
	if json.Unmarshal([]byte(arguments), &request) != nil {
		return false
	}
	p := strings.TrimPrefix(strings.TrimSpace(request.Path), "./")
	if portablepath.CheckPath(root, p) != nil {
		return false
	}
	dir, _, _ := strings.Cut(p, "/")
	switch dir {
	case "chapters", "references", "setting":
		switch strings.ToLower(path.Ext(p)) {
		case ".md", ".txt", ".csv", ".tsv":
			return !strings.HasPrefix(strings.ToLower(p), "setting/lore/")
		}
	}
	return p == "ideas.md" || p == "CREATOR.md"
}
