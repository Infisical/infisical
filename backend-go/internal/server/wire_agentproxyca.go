package server

import (
	"context"

	proxycahandler "github.com/infisical/api/internal/domain/agentvault/agentproxyca/handler"
	proxycaservice "github.com/infisical/api/internal/domain/agentvault/agentproxyca/service"
	proxycastore "github.com/infisical/api/internal/domain/agentvault/agentproxyca/store"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *proxycahandler.Handler
	RegisterDomain(Domain{
		Name: "agentvault/agentproxyca",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := proxycaservice.New(ctx, w.Logger, &proxycaservice.Deps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) proxycaservice.Stores {
					return proxycaservice.Stores{Configs: proxycastore.NewPostgres(c)}
				}),
				Configs:    proxycastore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				OrgCiphers: agentProxyCAOrgCiphers{w},
				License:    gatewayLicense{w},
				Membership: agentProxyCAMembership{w},
			})
			handler = proxycahandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/organization/agent-proxy-ca", handler.Register)
		},
	})
}

type agentProxyCAOrgCiphers struct{ w *Wiring }

func (c agentProxyCAOrgCiphers) OrganizationCipher(ctx context.Context, orgID string) (proxycaservice.Cipher, error) {
	return gatewayOrgCiphers(c).OrganizationCipher(ctx, orgID)
}

type agentProxyCAMembership struct{ w *Wiring }

// AssertMember is orgPermissionService.getOrgPermission({ actor }): it fails for an actor outside the org.
func (m agentProxyCAMembership) AssertMember(ctx context.Context, actor *auth.Identity) error {
	_, err := Resolve[*orgpermission.Service](m.w, OrgPermissionServiceName).GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	return err
}
