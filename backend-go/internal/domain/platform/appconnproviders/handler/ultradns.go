package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func (h *Handler) registerUltraDNS(r *route.Router) {
	lookup(r, "/{connectionId}/ultradns-zones", "listUltraDnsZones", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]idName, error) {
			zones, err := h.lookups.ListUltraDNSZones(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := make([]idName, 0, len(zones))
			for _, zone := range zones {
				res = append(res, idName{ID: zone.ID, Name: zone.Name})
			}
			return &res, nil
		})
}
