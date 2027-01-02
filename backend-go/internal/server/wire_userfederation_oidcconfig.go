package server

import (
	"context"
	"net"
	"net/url"

	"github.com/google/uuid"

	oidchandler "github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/handler"
	oidcservice "github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/service"
	oidcstore "github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/store"
	samlservice "github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/iputil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OidcConfig is the name other domains Resolve for an org's OIDC sign-in config (*oidcservice.Service).
const OidcConfig = "platform/userfederation/oidcconfig"

func init() {
	var handler *oidchandler.Handler
	RegisterDomain(Domain{
		Name: OidcConfig,
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			svc := oidcservice.New(ctx, w.Logger, &oidcservice.Deps{
				Store:         oidcstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Runner:        pgtx.NewRunner(w.Infra.DB, oidcstore.NewPostgres),
				Permission:    oidcConfigPermission{ssoConfigPermission{w.Services.Platform.Permission}},
				License:       ssoConfigLicense{w},
				Organizations: oidcConfigOrganizations{ssoConfigOrganizations{w.Infra.DB}},
				Methods:       activeSsoMethods{w.Infra.DB},
				Enforcement:   lazySsoEnforcement{w},
				Cipher:        githubOrgSyncCipher{w},
				URLs: savedURLCheck{
					skip:          cfg.IsDevelopmentMode,
					allowInternal: cfg.AllowInternalIPConnections,
					resolver:      net.DefaultResolver,
				},
				SMTP:    lazySMTPHealth{w},
				IsCloud: cfg.IsCloud,
			})
			Provide(w, OidcConfig, svc)
			handler = oidchandler.New(svc, w.Services.Platform.AuditLog, githubOrgSyncTelemetry{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/sso/oidc", func(r *route.Router) {
				handler.Register(r)
				ssoSignInHandler.RegisterOIDC(r)
			})
		},
	})
}

type oidcConfigPermission struct{ sso ssoConfigPermission }

func (p oidcConfigPermission) AssertSso(ctx context.Context, actor *auth.Identity, action oidcservice.Action) error {
	return p.sso.AssertSso(ctx, actor, samlservice.Action(action))
}

type oidcConfigOrganizations struct{ ssoConfigOrganizations }

func (o oidcConfigOrganizations) FindOrg(ctx context.Context, orgID uuid.UUID) (*oidcservice.Org, error) {
	org, err := o.ssoConfigOrganizations.FindOrg(ctx, orgID)
	if err != nil || org == nil {
		return nil, err
	}
	return &oidcservice.Org{Name: org.Name, Settings: org.Settings}, nil
}

// savedURLCheck is the check on a URL an admin saves, with the messages of the TS
// blockLocalAndPrivateIpAddresses. It only resolves the host: requests to the URL go through the
// egress policy, which checks the address actually dialed.
type savedURLCheck struct {
	skip          bool
	allowInternal bool
	resolver      *net.Resolver
}

func (c savedURLCheck) AssertURLAllowed(ctx context.Context, raw string) error {
	if c.skip {
		return nil
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" {
		return errutil.BadRequest("Invalid URL")
	}
	if parsed.User != nil {
		return errutil.BadRequest("URLs with user credentials (e.g., user:pass@) are not allowed")
	}
	host := parsed.Hostname()
	addresses := []string{host}
	if net.ParseIP(host) == nil {
		if !c.allowInternal && (host == "localhost" || host == "host.docker.internal") {
			return errutil.BadRequest("Local IPs not allowed as URL")
		}
		if addresses, err = c.resolver.LookupHost(ctx, host); err != nil || len(addresses) == 0 {
			return errutil.BadRequest("Could not resolve hostname to any IP address")
		}
	}
	if c.allowInternal {
		return nil
	}
	for _, address := range addresses {
		if private, err := iputil.IsPrivateIP(address); err != nil || private {
			return errutil.BadRequest("Local IPs not allowed as URL")
		}
	}
	return nil
}
