package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type nutanixClustersRes struct {
	Clusters []idName `json:"clusters"`
}

func (h *Handler) registerNutanixPrismCentral(r *route.Router) {
	lookup(r, "/{connectionId}/clusters", "listNutanixPrismCentralClusters", machineAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*nutanixClustersRes, error) {
			clusters, err := h.lookups.ListNutanixClusters(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := nutanixClustersRes{Clusters: make([]idName, 0, len(clusters))}
			for _, cluster := range clusters {
				res.Clusters = append(res.Clusters, idName{ID: cluster.ID, Name: cluster.Name})
			}
			return &res, nil
		})
}
