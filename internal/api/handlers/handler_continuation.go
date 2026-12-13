package handlers

import (
	"context"
	"errors"

	"denova/internal/app/continuation"
	"denova/internal/revisionfile"
	"github.com/cloudwego/hertz/pkg/app"
	"github.com/cloudwego/hertz/pkg/protocol/consts"
)

// HandleBookContinuation inspects the saved cursor on GET. Only an explicit
// local POST may synchronize missing notes or issue a one-turn snapshot.
func (h *Handlers) HandleBookContinuation(ctx context.Context, c *app.RequestContext) {
	scope, ok := requireProjectScope(c)
	if !ok {
		return
	}
	sync := string(c.Method()) == consts.MethodPost
	if sync && len(c.Request.Body()) > 0 && decodeStrictJSONRequest(c.Request.Body(), &struct{}{}) != nil {
		writeErrorKey(c, consts.StatusBadRequest, "api.continuation.failed")
		return
	}
	status, err := h.app.BookContinuation(ctx, scope.ProjectID, sync, requestLocale(c))
	if err != nil {
		if errors.Is(err, continuation.ErrChanged) || errors.Is(err, revisionfile.ErrRevisionConflict) {
			writeErrorKey(c, consts.StatusConflict, "api.continuation.changed")
		} else {
			writeErrorKey(c, consts.StatusBadRequest, "api.continuation.failed")
		}
		return
	}
	writeJSON(c, consts.StatusOK, map[string]any{"continuation": status})
}
