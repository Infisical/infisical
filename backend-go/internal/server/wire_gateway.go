package server

import (
	"context"
	"encoding/json"

	gatewayhandler "github.com/infisical/api/internal/domain/platform/gateway/handler"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	gatewaystore "github.com/infisical/api/internal/domain/platform/gateway/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauthservice "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	resourceauthstore "github.com/infisical/api/internal/domain/platform/resourceauth/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/gocasl"
)

func init() {
	var pools *gatewayhandler.PoolHandler
	RegisterDomain(Domain{
		Name: "platform/gateway",
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			poolService := gatewayservice.NewPoolService(ctx, w.Logger, &gatewayservice.PoolDeps{
				Pools:      gatewaystore.NewPostgresPools(conn),
				Gateways:   gatewaystore.NewPostgresGateways(conn),
				Usage:      gatewayUsage{db: w.Infra.DB},
				Permission: gatewayPermission{w.Services.Platform.Permission},
				License:    gatewayLicense{w},
				Reviewers:  gatewayReviewers{w},
			})
			pools = gatewayhandler.NewPoolHandler(poolService, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/gateway-pools", pools.Register)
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
