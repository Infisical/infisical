package server

import (
	"context"
	"net"
	"net/netip"
	"time"

	"github.com/google/uuid"
	gatewayhandler "github.com/infisical/api/internal/domain/platform/gateway/handler"
	gatewaymodels "github.com/infisical/api/internal/domain/platform/gateway/models"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	gatewaystore "github.com/infisical/api/internal/domain/platform/gateway/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauthservice "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newGatewayRelayHandler(ctx context.Context, w *Wiring, login *gatewayservice.LoginService) *gatewayhandler.RelayHandler {
	conn := pgtx.PoolConn(w.Infra.DB)
	cfg := w.Infra.Config
	hosts := gatewayRelayHosts{policy: HostEgressPolicy(cfg, false), isCloud: cfg.IsCloud, resolver: net.DefaultResolver}
	relayCAs := gatewayservice.NewRelayCAService(ctx, w.Logger, &gatewayservice.RelayCADeps{
		Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) gatewayservice.RelayCAStores {
			return gatewayservice.RelayCAStores{
				InstanceRelayCAs: gatewaystore.NewPostgresInstanceRelayCAs(c),
				OrgRelayCAs:      gatewaystore.NewPostgresOrgRelayCAs(c),
				Locks:            gatewaystore.NewPostgresLocks(c),
			}
		}),
		Relays:           gatewaystore.NewPostgresRelays(conn),
		InstanceRelayCAs: gatewaystore.NewPostgresInstanceRelayCAs(conn),
		OrgRelayCAs:      gatewaystore.NewPostgresOrgRelayCAs(conn),
		RootCipher:       lazyRootKeyCipher{w},
		OrgCiphers:       gatewayOrgCiphers{w},
		Hosts:            hosts,
	})
	relayService := gatewayservice.NewRelayService(ctx, w.Logger, &gatewayservice.RelayDeps{
		Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) gatewayservice.RelayStores {
			return gatewayservice.RelayStores{Relays: gatewaystore.NewPostgresRelays(c)}
		}),
		Relays:      gatewaystore.NewPostgresRelays(conn),
		Gateways:    gatewaystore.NewPostgresGateways(conn),
		Permission:  gatewayPermission{w.Services.Platform.Permission},
		License:     gatewayLicense{w},
		Hosts:       hosts,
		Credentials: relayCAs,
		Probe:       gatewayRelayProbe{},
		AuthMethods: gatewayRelayAuthMethods{w},
		AuthBinder: func(tx *pgtx.Tx) gatewayservice.RelayAuthBinder {
			return gatewayResourceAuth{w}.service().Within(tx)
		},
	})
	return gatewayhandler.NewRelayHandler(relayService, login, w.Services.Platform.AuditLog, gatewayRelayLoginAudit{w}, cfg.RelayAuthSecret)
}

// gatewayRelayHosts is verifyHostInputValidity (validate-host.ts) for a relay host: it refuses,
// when the relay is saved, a host the egress policy would refuse to dial.
type gatewayRelayHosts struct {
	policy   egress.Policy
	isCloud  bool
	resolver *net.Resolver
}

func (h gatewayRelayHosts) AssertRelayHostValid(ctx context.Context, host string) error {
	if h.policy.AllowInternal && h.policy.Reserved == nil {
		return nil
	}
	addrs := []netip.Addr{}
	if addr, err := netip.ParseAddr(host); err == nil {
		addrs = append(addrs, addr)
	} else {
		resolved, err := h.resolver.LookupNetIP(ctx, "ip", host)
		if err != nil {
			return errutil.InternalServer("Failed to resolve relay host").WithErrf("resolving relay host %q: %w", host, err)
		}
		addrs = resolved
	}
	for _, addr := range addrs {
		err := h.policy.CheckAddr(ctx, addr)
		if err == nil {
			continue
		}
		if message, refused := (egress.HostRefusal{Host: host, IsCloud: h.isCloud}).Message(err); refused {
			return errutil.BadRequest("%s", message)
		}
		return errutil.InternalServer("Failed to validate relay host").WithErrf("checking relay host %q: %w", host, err)
	}
	return nil
}

// gatewayOrgCiphers hands the relay CA service an org's KMS data key cipher.
type gatewayOrgCiphers struct{ w *Wiring }

func (c gatewayOrgCiphers) OrganizationCipher(ctx context.Context, orgID string) (gatewayservice.Cipher, error) {
	id, err := uuid.Parse(orgID)
	if err != nil {
		return nil, errutil.BadRequest("Invalid organization ID")
	}
	return Resolve[*kmsservice.DataKeys](c.w, KmsCoreDataKeys).OrganizationCipher(ctx, id)
}

// gatewayRelayProbe refuses until the relay tunnel client is ported.
type gatewayRelayProbe struct{}

func (gatewayRelayProbe) Probe(context.Context, *gatewayservice.RelayClientCredentials, time.Duration) error {
	return errutil.NotImplemented("Probing a relay is not available on this server yet")
}

type gatewayRelayAuthMethods struct{ w *Wiring }

func (a gatewayRelayAuthMethods) Find(ctx context.Context, relay *gatewaymodels.Relay, from pgtx.ReadFrom) (*gatewayservice.AuthMethod, error) {
	resourceAuth := Resolve[*resourceauthservice.Service](a.w, "platform/resourceauth")
	ref := resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceRelay, ID: relay.ID()}
	orgID, legacyIdentityID := "", ""
	if id := relay.OrgID(); id != nil {
		orgID = *id
	}
	if id := relay.IdentityID(); id != nil {
		legacyIdentityID = *id
	}
	view, err := resourceAuth.GetView(ctx, ref, orgID, legacyIdentityID, from)
	if err != nil || view == nil {
		return nil, err
	}
	canRevoke, err := resourceAuth.CanRevoke(ctx, ref, relay.TokenVersion(), legacyIdentityID)
	if err != nil {
		return nil, err
	}
	return &gatewayservice.AuthMethod{View: view, CanRevoke: canRevoke}, nil
}

type gatewayRelayLoginAudit struct{ w *Wiring }

func (a gatewayRelayLoginAudit) RecordRelayLogin(ctx context.Context, orgID, relayID string, event audit.Event, userAgentType audit.UserAgentType) {
	orgUUID, err := uuid.Parse(orgID)
	if err == nil {
		var system *auth.Identity
		if system, err = a.w.Services.Platform.ApiAuthenticator.System(ctx, orgUUID); err == nil {
			client := reqctx.ClientFrom(ctx)
			err = a.w.Services.Platform.AuditLog.RecordOrFail(ctx, system, &audit.RecordInput{
				Event:         event,
				Actor:         &audit.Actor{Type: audit.ActorTypeRelay, Metadata: audit.RelayActorMetadata{RelayID: relayID}},
				IPAddress:     client.IP,
				UserAgent:     client.UserAgent,
				UserAgentType: string(userAgentType),
			})
		}
	}
	if err != nil {
		a.w.Logger.ErrorContext(ctx, "relay login: failed to record audit log",
			"event", string(event.Type), "relayId", relayID, "error", err)
	}
}
