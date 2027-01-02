package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type zabbixHost struct {
	HostID string `json:"hostId"`
	Host   string `json:"host"`
}

func (h *Handler) registerZabbix(r *route.Router) {
	lookup(r, "/{connectionId}/hosts", "listZabbixHosts", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*[]zabbixHost, error) {
			hosts, err := h.lookups.ListZabbixHosts(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := make([]zabbixHost, 0, len(hosts))
			for _, host := range hosts {
				res = append(res, zabbixHost{HostID: host.HostID, Host: host.Host})
			}
			return &res, nil
		})
}
