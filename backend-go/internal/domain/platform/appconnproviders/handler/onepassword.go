package handler

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func (h *Handler) registerOnePassword(r *route.Router) {
	lookup(r, "/{connectionId}/vaults", "listOnePasswordVaults", sessionAuth(), func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]service.OnePasswordVault, error) {
		vaults, err := h.lookups.ListOnePasswordVaults(ctx, actor, connectionID(req.ConnectionID))
		return &vaults, err
	})
}
