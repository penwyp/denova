package handlers

import (
	"context"
	"strings"

	nova "denova/internal/app"
	"denova/internal/app/bookpackage"
	"github.com/cloudwego/hertz/pkg/app"
	"github.com/cloudwego/hertz/pkg/protocol/consts"
)

// HandleBookPackage shares a single, loopback-only contract with the shelf
// and the stdio adapter. Upload bytes, never a client-provided host path.
func (h *Handlers) HandleBookPackage(ctx context.Context, c *app.RequestContext) {
	contentType, _, _ := strings.Cut(string(c.ContentType()), ";")
	if !strings.EqualFold(strings.TrimSpace(contentType), "application/zip") || len(c.Request.Body()) > bookpackage.MaxBytes {
		writeJSON(c, consts.StatusBadRequest, nova.BookPackageResult{Status: "invalid", Code: "INVALID_PACKAGE"})
		return
	}
	req := nova.BookPackageRequest{Action: c.Query("action"), Title: c.Query("title"), Policy: c.Query("policy"), PlanID: c.Query("plan")}
	result := h.app.ImportBookPackage(ctx, c.Request.Body(), req)
	status := consts.StatusOK
	if result.Status == "invalid" {
		status = consts.StatusBadRequest
	} else if req.Action == "apply" && result.Status != "done" {
		status = consts.StatusConflict
	}
	writeJSON(c, status, result)
}

// HandleBookImportReceipt restores shortcuts without storing a host path in a portable project.
func (h *Handlers) HandleBookImportReceipt(ctx context.Context, c *app.RequestContext) {
	scope, ok := requireProjectScope(c)
	if !ok {
		return
	}
	receipt, err := h.app.BookImportReceipt(ctx, scope.ProjectID)
	if err != nil {
		writeProjectBookError(c, err, "api.workspace.summaryFailed")
		return
	}
	writeJSON(c, consts.StatusOK, map[string]any{"receipt": receipt})
}
