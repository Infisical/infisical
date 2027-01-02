package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func (h *Handler) registerHCVault(r *route.Router) {
	lookup(r, "/{connectionId}/mounts", "listHcVaultMounts", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]string, error) {
			mounts, err := h.lookups.ListHCVaultMounts(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			return &mounts, nil
		})
}
