package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func (h *Handler) registerSpacelift(r *route.Router) {
	// The TS route declares no operationId; this one follows the naming of its siblings.
	lookup(r, "/{connectionId}/contexts", "listSpaceliftContexts", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]idName, error) {
			contexts, err := h.lookups.ListSpaceliftContexts(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := make([]idName, 0, len(contexts))
			for _, item := range contexts {
				res = append(res, idName{ID: item.ID, Name: item.Name})
			}
			return &res, nil
		})
}
