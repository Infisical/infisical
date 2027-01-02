package server

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	gatewayhandler "github.com/infisical/api/internal/domain/platform/gateway/handler"
	gatewaymodels "github.com/infisical/api/internal/domain/platform/gateway/models"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	gatewaystore "github.com/infisical/api/internal/domain/platform/gateway/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauthservice "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	resourceauthstore "github.com/infisical/api/internal/domain/platform/resourceauth/store"
	updatecheckservice "github.com/infisical/api/internal/domain/platform/updatecheck/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/gocasl"
)

// gatewayReadServiceName is what other domains resolve to read gateways, pools and relays:
// Resolve[*gatewayservice.ReadService](w, gatewayReadServiceName).
const gatewayReadServiceName = "platform/gateway/read"

func init() {
	var pools *gatewayhandler.PoolHandler
	var gatewaysV2 *gatewayhandler.GatewayV2Handler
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

			gatewayService := gatewayservice.NewGatewayService(ctx, w.Logger, &gatewayservice.GatewayDeps{
				Gateways:    gatewaystore.NewPostgresGateways(conn),
				Usage:       gatewayUsage{db: w.Infra.DB},
				Permission:  gatewayPermission{w.Services.Platform.Permission},
				Reviewers:   gatewayReviewers{w},
				AuthMethods: gatewayAuthMethods{w},
				Load:        gatewayReportedLoad{w.Infra.KeyStore},
			})
			gatewaysV2 = gatewayhandler.NewGatewayV2Handler(gatewayService, gatewayCLIReleases{w}, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/gateway-pools", pools.Register)
			w.Router.Route("/api/v2/gateways", gatewaysV2.Register)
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
		return errutil.Forbidden("You are not allowed to %s on %s", action, subject).WithName("PermissionDenied")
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

func (a gatewayAuthMethods) Find(ctx context.Context, gateway *gatewaymodels.Gateway) (*gatewayservice.AuthMethod, error) {
	resourceAuth := Resolve[*resourceauthservice.Service](a.w, "platform/resourceauth")
	ref := resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceGateway, ID: gateway.ID()}
	legacyIdentityID := ""
	if id := gateway.IdentityID(); id != nil {
		legacyIdentityID = *id
	}
	view, err := resourceAuth.GetView(ctx, ref, gateway.OrgID(), legacyIdentityID, pgtx.Replica)
	if err != nil || view == nil {
		return nil, err
	}
	canRevoke, err := resourceAuth.CanRevoke(ctx, ref, gateway.TokenVersion(), legacyIdentityID)
	if err != nil {
		return nil, err
	}
	return &gatewayservice.AuthMethod{View: view, CanRevoke: canRevoke}, nil
}

// gatewayReportedLoadTTL bounds how long pool selection trusts a report (gateway-load-cache.ts).
const gatewayReportedLoadTTL = 60 * time.Second

type gatewayReportedLoad struct{ keys keystore.KeyStore }

// Record writes "<channels>:<unix ms>", the value pods of the TS backend read and write.
func (l gatewayReportedLoad) Record(ctx context.Context, gatewayID string, activeChannels int) error {
	value := fmt.Sprintf("%d:%d", activeChannels, time.Now().UnixMilli())
	return l.keys.SetItemWithExpiry(ctx, keystore.PrefixGatewayReportedLoad(gatewayID), gatewayReportedLoadTTL, value)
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
