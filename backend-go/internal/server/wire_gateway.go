package server

import (
	"context"
	"encoding/json"
	"net"

	"github.com/google/uuid"
	gatewayhandler "github.com/infisical/api/internal/domain/platform/gateway/handler"
	gatewaymodels "github.com/infisical/api/internal/domain/platform/gateway/models"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	gatewaystore "github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/domain/platform/gateway/tunnel"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauthservice "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	resourceauthstore "github.com/infisical/api/internal/domain/platform/resourceauth/store"
	updatecheckservice "github.com/infisical/api/internal/domain/platform/updatecheck/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/gocasl"
)

// gatewayReadServiceName is what other domains resolve to read gateways, pools and relays:
// Resolve[*gatewayservice.ReadService](w, gatewayReadServiceName).
const gatewayReadServiceName = "platform/gateway/read"

// GatewayConnectionServiceName resolves to *gatewayservice.ConnectionService: the tunnel credentials
// a consumer needs to reach a private resource through a gateway.
const GatewayConnectionServiceName = "platform/gateway/connection"

// GatewayRoutingServiceName resolves to *gatewayservice.RoutingService: pool member selection and failover.
const GatewayRoutingServiceName = "platform/gateway/routing"

// GatewayAttachServiceName resolves to *gatewayservice.AttachService: checks before storing a binding.
const GatewayAttachServiceName = "platform/gateway/attach"

// GatewayTunnelClientName resolves to *tunnel.Client, which opens those tunnels.
const GatewayTunnelClientName = "platform/gateway/tunnel"

func init() {
	var pools *gatewayhandler.PoolHandler
	var gatewaysV2 *gatewayhandler.GatewayV2Handler
	var gatewaysV3 *gatewayhandler.GatewayV3Handler
	var relays *gatewayhandler.RelayHandler
	RegisterDomain(Domain{
		Name: "platform/gateway",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			Provide(w, gatewayReadServiceName, gatewayservice.NewReadService(ctx, w.Logger, &gatewayservice.ReadDeps{
				Gateways: gatewaystore.NewPostgresGateways(conn),
				Pools:    gatewaystore.NewPostgresPools(conn),
				Relays:   gatewaystore.NewPostgresRelays(conn),
			}))
			poolService := gatewayservice.NewPoolService(ctx, w.Logger, &gatewayservice.PoolDeps{
				Pools:      gatewaystore.NewPostgresPools(conn),
				Gateways:   gatewaystore.NewPostgresGateways(conn),
				Usage:      gatewayUsage{db: w.Infra.DB},
				Permission: gatewayPermission{w.Services.Platform.Permission},
				License:    gatewayLicense{w},
				Reviewers:  gatewayReviewers{w},
			})
			pools = gatewayhandler.NewPoolHandler(poolService, w.Services.Platform.AuditLog)

			cfg := w.Infra.Config
			relayHosts := gatewayRelayHosts{policy: HostEgressPolicy(cfg, false), isCloud: cfg.IsCloud, resolver: net.DefaultResolver}
			directHosts := gatewayRelayHosts{policy: gatewayDirectPolicy(cfg), isCloud: cfg.IsCloud, resolver: net.DefaultResolver}
			relayCAs := newGatewayRelayCAs(ctx, w, relayHosts)
			orgCAs := gatewayservice.NewOrgGatewayCAService(ctx, w.Logger, &gatewayservice.OrgGatewayCADeps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) gatewayservice.OrgGatewayCAStores {
					return gatewayservice.OrgGatewayCAStores{OrgGatewayCAs: gatewaystore.NewPostgresOrgGatewayCAs(c), Locks: gatewaystore.NewPostgresLocks(c)}
				}),
				OrgGatewayCAs: gatewaystore.NewPostgresOrgGatewayCAs(conn),
				OrgCiphers:    gatewayOrgCiphers{w},
			})
			connections := gatewayservice.NewConnectionService(ctx, w.Logger, &gatewayservice.ConnectionDeps{
				Gateways: gatewaystore.NewPostgresGateways(conn),
				CAs:      orgCAs,
				Relays:   relayCAs,
			})
			loadCache := tunnel.NewLoadCache(w.Logger, w.Infra.KeyStore)
			tunnels := tunnel.NewClient(w.Logger, &tunnel.Deps{
				Direct:          gatewayDirectPolicy(cfg),
				Relay:           HostEgressPolicy(cfg, false),
				Load:            loadCache,
				DevelopmentMode: cfg.IsDevelopmentMode,
				IsCloud:         cfg.IsCloud,
			})
			Provide(w, GatewayConnectionServiceName, connections)
			routing := gatewayservice.NewRoutingService(ctx, w.Logger, &gatewayservice.RoutingDeps{
				Pools: gatewaystore.NewPostgresPools(conn), Load: loadCache,
			})
			attach := gatewayservice.NewAttachService(ctx, w.Logger, &gatewayservice.AttachDeps{
				Gateways: gatewaystore.NewPostgresGateways(conn), Pools: gatewaystore.NewPostgresPools(conn),
				Permission: gatewayPermission{w.Services.Platform.Permission}, License: gatewayLicense{w},
				Settings: gatewayOrgSettings{db: w.Infra.DB},
			})
			review := gatewayservice.NewKubernetesReviewService(ctx, w.Logger, &gatewayservice.KubernetesReviewDeps{
				Gateways: gatewaystore.NewPostgresGateways(conn), Pools: gatewaystore.NewPostgresPools(conn),
				Routing: routing, Connections: connections, Tunnels: tunnels, Proxies: gatewayResourceAuth{w},
			})
			Provide(w, GatewayRoutingServiceName, routing)
			Provide(w, GatewayAttachServiceName, attach)
			Provide(w, GatewayTunnelClientName, tunnels)

			gatewayService := gatewayservice.NewGatewayService(ctx, w.Logger, &gatewayservice.GatewayDeps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) gatewayservice.GatewayStores {
					return gatewayservice.GatewayStores{Gateways: gatewaystore.NewPostgresGateways(c), Locks: gatewaystore.NewPostgresLocks(c)}
				}),
				Gateways: gatewaystore.NewPostgresGateways(conn),
				License:  gatewayLicense{w},
				AuthBinder: func(tx *pgtx.Tx) gatewayservice.GatewayAuthBinder {
					return gatewayResourceAuth{w}.service().Within(tx)
				},
				Usage:       gatewayUsage{db: w.Infra.DB},
				Permission:  gatewayPermission{w.Services.Platform.Permission},
				Reviewers:   gatewayReviewers{w},
				AuthMethods: gatewayAuthMethods{w},
				Load:        loadCache,
				Relays:      gatewaystore.NewPostgresRelays(conn),
				OrgCAs:      orgCAs,
				RelayCreds:  relayCAs,
				Hosts:       directHosts,
				Connections: connections,
				Probe:       tunnels,
				OrgCiphers:  gatewayOrgCiphers{w},
				IsCloud:     cfg.IsCloud,
				Kubernetes:  gatewayResourceAuth{w},
				Review:      review,
				Attach:      attach,
			})
			gatewaysV2 = gatewayhandler.NewGatewayV2Handler(gatewayService, gatewayCLIReleases{w}, w.Services.Platform.AuditLog)

			resourceAuth := gatewayResourceAuth{w}
			loginService := gatewayservice.NewLoginService(ctx, w.Logger, &gatewayservice.LoginDeps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) gatewayservice.LoginStores {
					return gatewayservice.LoginStores{Gateways: gatewaystore.NewPostgresGateways(c), Relays: gatewaystore.NewPostgresRelays(c)}
				}),
				Gateways:      gatewaystore.NewPostgresGateways(conn),
				Relays:        gatewaystore.NewPostgresRelays(conn),
				Permission:    gatewayPermission{w.Services.Platform.Permission},
				Verifier:      resourceAuth,
				Tokens:        resourceAuth,
				AuthMethods:   resourceAuth,
				AuthMethodsTx: func(tx *pgtx.Tx) gatewayservice.AuthMethodsTx { return resourceAuth.service().Within(tx) },
				Review:        review,
				Attach:        attach,
			})
			gatewaysV3 = gatewayhandler.NewGatewayV3Handler(gatewayService, loginService, gatewayCLIReleases{w},
				w.Services.Platform.AuditLog, gatewayLoginAudit{w})
			relays = newGatewayRelayHandler(ctx, w, loginService, relayHosts, relayCAs, tunnels)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/gateway-pools", pools.Register)
			w.Router.Route("/api/v2/gateways", gatewaysV2.Register)
			w.Router.Route("/api/v3/gateways", gatewaysV3.Register)
			w.Router.Route("/api/v1/relays", relays.RegisterV1)
			w.Router.Route("/api/v2/relays", relays.RegisterV2)
		},
	})
}

// gatewayMemberActions is what the built-in member role may do on the gateway subjects
// (org-permission-set.ts). The built-in admin role may do everything, no-access nothing.
var gatewayMemberActions = map[gatewayservice.Subject][]gatewayservice.Action{
	gatewayservice.SubjectGateway: {
		gatewayservice.ActionListGateways, gatewayservice.ActionCreateGateways, gatewayservice.ActionAttachGateways,
	},
	gatewayservice.SubjectGatewayPool: {
		gatewayservice.ActionListGatewayPools, gatewayservice.ActionAttachGatewayPools,
	},
	gatewayservice.SubjectRelay: {
		gatewayservice.ActionListRelays, gatewayservice.ActionCreateRelays, gatewayservice.ActionEditRelays,
	},
}

type gatewayPermission struct{ permission *permission.Service }

func (p gatewayPermission) Assert(ctx context.Context, actor *auth.Identity, action gatewayservice.Action, subject gatewayservice.Subject) error {
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	grants, member, err := p.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, actor.OrgID)
	if err != nil {
		return err
	}
	if !member {
		return errutil.Forbidden(
			"You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
			actor.OrgID, actor.Actor)
	}
	if !gatewayGrantsAllow(grants, action, subject) {
		return errutil.Forbidden("You are not allowed to %s on %s", action, subject).WithName("PermissionDenied").WithDetails([]any{})
	}
	return nil
}

// gatewayGrantsAllow applies the CASL rule order over everything the actor holds: the last rule that matches decides.
func gatewayGrantsAllow(grants []permission.OrgGrant, action gatewayservice.Action, subject gatewayservice.Subject) bool {
	allowed := false
	for _, grant := range grants {
		switch {
		case grant.Permissions != nil:
			var packed []gocasl.PackedRule
			if err := json.Unmarshal([]byte(*grant.Permissions), &packed); err != nil {
				continue
			}
			for _, rule := range gocasl.UnpackRules(packed) {
				if ruleCovers(rule.Subject, string(subject), "all") && ruleCovers(rule.Action, string(action), "manage") {
					allowed = !rule.Inverted
				}
			}
		case grant.Role == orgRoleAdmin:
			allowed = true
		case grant.Role == orgRoleMember:
			for _, memberAction := range gatewayMemberActions[subject] {
				if memberAction == action {
					allowed = true
				}
			}
		}
	}
	return allowed
}

type gatewayLicense struct{ w *Wiring }

func (l gatewayLicense) service() *licenseservice.Service {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName)
}

func (l gatewayLicense) HasFeature(ctx context.Context, orgID string, feature licensemodels.PlanFeature) bool {
	return l.service().GetPlan(ctx, orgID).Has(feature)
}

func (l gatewayLicense) ResourceLimits(ctx context.Context, orgID string) licensemodels.ResourceLimits {
	return l.service().GetResourceLimits(ctx, orgID)
}

type gatewayReviewers struct{ w *Wiring }

func (r gatewayReviewers) list(ctx context.Context, through resourceauthstore.KubernetesReviewer) ([]gatewayservice.KubernetesReviewer, error) {
	refs, err := Resolve[*resourceauthservice.Service](r.w, "platform/resourceauth").ListKubernetesReviewers(ctx, through)
	if err != nil {
		return nil, err
	}
	reviewers := make([]gatewayservice.KubernetesReviewer, len(refs))
	for i, ref := range refs {
		reviewers[i] = gatewayservice.KubernetesReviewer{
			IsGateway: ref.Type == resourceauthmodels.ResourceGateway, ID: ref.ID, Label: ref.Type.Label(),
		}
	}
	return reviewers, nil
}

func (r gatewayReviewers) ListThroughPool(ctx context.Context, poolID string) ([]gatewayservice.KubernetesReviewer, error) {
	return r.list(ctx, resourceauthstore.KubernetesReviewer{GatewayPoolID: poolID})
}

func (r gatewayReviewers) ListThroughGateway(ctx context.Context, gatewayID string) ([]gatewayservice.KubernetesReviewer, error) {
	return r.list(ctx, resourceauthstore.KubernetesReviewer{GatewayID: gatewayID})
}

type gatewayAuthMethods struct{ w *Wiring }

func (a gatewayAuthMethods) Find(ctx context.Context, gateway *gatewaymodels.Gateway, from pgtx.ReadFrom) (*gatewayservice.AuthMethod, error) {
	resourceAuth := Resolve[*resourceauthservice.Service](a.w, "platform/resourceauth")
	ref := resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceGateway, ID: gateway.ID()}
	legacyIdentityID := ""
	if id := gateway.IdentityID(); id != nil {
		legacyIdentityID = *id
	}
	view, err := resourceAuth.GetView(ctx, ref, gateway.OrgID(), legacyIdentityID, from)
	if err != nil || view == nil {
		return nil, err
	}
	canRevoke, err := resourceAuth.CanRevoke(ctx, ref, gateway.TokenVersion(), legacyIdentityID)
	if err != nil {
		return nil, err
	}
	return &gatewayservice.AuthMethod{View: view, CanRevoke: canRevoke}, nil
}

// gatewayResourceAuth is Resource Auth as the gateway login service uses it. It resolves the
// service per call because Resource Auth is built after this domain.
type gatewayResourceAuth struct{ w *Wiring }

func (a gatewayResourceAuth) service() *resourceauthservice.Service {
	return Resolve[*resourceauthservice.Service](a.w, "platform/resourceauth")
}

func (a gatewayResourceAuth) VerifyAws(ctx context.Context, target resourceauthservice.LoginTarget, request awssts.SignedRequest) (*resourceauthservice.AwsLogin, error) {
	return a.service().VerifyAws(ctx, target, request)
}

func (a gatewayResourceAuth) VerifyGcp(ctx context.Context, target resourceauthservice.LoginTarget, jwt string) (*resourceauthservice.GcpLogin, error) {
	return a.service().VerifyGcp(ctx, target, jwt)
}

func (a gatewayResourceAuth) VerifyKubernetes(ctx context.Context, target resourceauthservice.LoginTarget, jwt string, proxyResolver resourceauthservice.KubernetesProxyResolver) (*resourceauthservice.KubernetesLogin, error) {
	return a.service().VerifyKubernetes(ctx, target, jwt, proxyResolver)
}

func (a gatewayResourceAuth) FindKubernetesProxyOf(ctx context.Context, resource resourceauthmodels.ResourceRef) (*resourceauthservice.KubernetesProxy, error) {
	return a.service().FindKubernetesProxyOf(ctx, resource)
}

func (a gatewayResourceAuth) PreflightKubernetes(ctx context.Context, orgID string, config *resourceauthservice.KubernetesDestinationInput, proxyResolver resourceauthservice.KubernetesProxyResolver) error {
	return a.service().PreflightKubernetes(ctx, orgID, config, proxyResolver)
}

func (a gatewayResourceAuth) EncryptKubernetesSecrets(ctx context.Context, orgID string, caCertificate, tokenReviewerJwt *string) (resourceauthservice.EncryptedKubernetesSecrets, error) {
	return a.service().EncryptKubernetesSecrets(ctx, orgID, caCertificate, tokenReviewerJwt)
}

func (a gatewayResourceAuth) VerifyEnrollmentToken(ctx context.Context, token string, expected resourceauthmodels.ResourceType) (*resourceauthservice.VerifiedEnrollmentToken, error) {
	return a.service().VerifyEnrollmentToken(ctx, token, expected)
}

func (a gatewayResourceAuth) MintEnrollmentToken(ctx context.Context, resource resourceauthmodels.ResourceRef, orgID string) (*resourceauthservice.MintedEnrollmentToken, error) {
	return a.service().MintEnrollmentToken(ctx, resource, orgID)
}

func (a gatewayResourceAuth) IssueAccessToken(resource resourceauthmodels.ResourceRef, orgID string, tokenVersion int) (string, error) {
	return a.service().IssueAccessToken(resource, orgID, tokenVersion)
}

func (a gatewayResourceAuth) FindMethod(ctx context.Context, resource resourceauthmodels.ResourceRef) (resourceauthmodels.MethodType, error) {
	return a.service().FindMethod(ctx, resource)
}

func (a gatewayResourceAuth) SetMethod(ctx context.Context, in *resourceauthservice.SetMethodParams) (*resourceauthservice.AuthMethodView, error) {
	return a.service().SetMethod(ctx, in)
}

// gatewayLoginAudit records login events on the platform acting in the gateway's organization,
// with the gateway as the actor. A failure is logged and never fails the login.
type gatewayLoginAudit struct{ w *Wiring }

func (a gatewayLoginAudit) RecordGatewayLogin(ctx context.Context, orgID, gatewayID string, event audit.Event, userAgentType audit.UserAgentType) {
	orgUUID, err := uuid.Parse(orgID)
	if err == nil {
		var system *auth.Identity
		if system, err = a.w.Services.Platform.ApiAuthenticator.System(ctx, orgUUID); err == nil {
			client := reqctx.ClientFrom(ctx)
			err = a.w.Services.Platform.AuditLog.RecordOrFail(ctx, system, &audit.RecordInput{
				Event:         event,
				Actor:         &audit.Actor{Type: audit.ActorTypeGateway, Metadata: audit.GatewayActorMetadata{GatewayID: gatewayID}},
				IPAddress:     client.IP,
				UserAgent:     client.UserAgent,
				UserAgentType: string(userAgentType),
			})
		}
	}
	if err != nil {
		a.w.Logger.ErrorContext(ctx, "gateway login: failed to record audit log",
			"event", string(event.Type), "gatewayId", gatewayID, "error", err)
	}
}

// gatewayDirectPolicy dials a gateway's direct address: a gateway sits on a private network, so only
// Infisical's own infrastructure is refused (assertHostNotInfisicalInfrastructure).
func gatewayDirectPolicy(cfg *config.Config) egress.Policy {
	if cfg.IsDevelopmentMode || cfg.IsTestMode {
		return egress.Policy{AllowInternal: true}
	}
	return egress.Policy{AllowInternal: true, Reserved: egress.NewReservedHosts(infisicalServiceHosts(cfg), net.DefaultResolver)}
}

type gatewayCLIReleases struct{ w *Wiring }

func (r gatewayCLIReleases) List(ctx context.Context) []gatewaymodels.CLIRelease {
	known := Resolve[*updatecheckservice.Service](r.w, updateCheckServiceName).CLIReleases(ctx)
	releases := make([]gatewaymodels.CLIRelease, len(known))
	for i, release := range known {
		releases[i] = gatewaymodels.CLIRelease{Version: release.Version, PublishedAt: release.PublishedAt, IsUrgent: release.Urgent}
	}
	return releases
}
