package handler

import (
	"context"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// nameID is the {name, id} item these listings return.
type nameID struct {
	Name string `json:"name"`
	ID   string `json:"id"`
}

type netlifyAccountsRes struct {
	Accounts []nameID `json:"accounts"`
}

type netlifySitesReq struct {
	ConnectionID string `path:"connectionId" validate:"uuid"`
	AccountID    string `path:"accountId"`
}

type netlifySitesRes struct {
	Sites []nameID `json:"sites"`
}

func (h *Handler) registerNetlify(r *route.Router) {
	lookup(r, "/{connectionId}/accounts", "listNetlifyAccounts", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*netlifyAccountsRes, error) {
			accounts, err := h.lookups.ListNetlifyAccounts(ctx, actor, connectionID(req.ConnectionID))
			if err != nil {
				return nil, err
			}
			res := netlifyAccountsRes{Accounts: make([]nameID, 0, len(accounts))}
			for _, account := range accounts {
				res.Accounts = append(res.Accounts, nameID{Name: account.Name, ID: account.ID})
			}
			return &res, nil
		})

	lookup(r, "/{connectionId}/accounts/{accountId}/sites", "listNetlifySites", sessionAuth(),
		func(ctx context.Context, actor *auth.Identity, req *netlifySitesReq) (*netlifySitesRes, error) {
			sites, err := h.lookups.ListNetlifySites(ctx, actor, connectionID(req.ConnectionID), req.AccountID)
			if err != nil {
				return nil, err
			}
			res := netlifySitesRes{Sites: make([]nameID, 0, len(sites))}
			for _, site := range sites {
				res.Sites = append(res.Sites, nameID{Name: site.Name, ID: site.ID})
			}
			return &res, nil
		})
}
