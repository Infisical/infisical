package service

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// OrgGatewaySettings reads the organization's "Require Gateway Pools" setting.
type OrgGatewaySettings interface {
	RequireGatewayPools(ctx context.Context, orgID string) (bool, error)
}

type AttachDeps struct {
	Gateways   store.Gateways
	Pools      store.Pools
	Permission Permission
	License    License
	Settings   OrgGatewaySettings
}

// AttachService holds the checks a consumer runs when it stores a gatewayId or gatewayPoolId.
// Spec: ee/services/gateway-attach/service.ts.
type AttachService struct {
	logger *slog.Logger
	deps   *AttachDeps
}

func NewAttachService(_ context.Context, logger *slog.Logger, deps *AttachDeps) *AttachService {
	return &AttachService{logger: logger, deps: deps}
}

// ResolveAttachableGatewayFromPool does not require a healthy member: a pool may be attached before its
// gateways connect.
func (s *AttachService) ResolveAttachableGatewayFromPool(ctx context.Context, actor *auth.Identity, poolID, orgID string) error {
	if err := assertPoolsOnPlan(ctx, s.deps.License, orgID); err != nil {
		return err
	}
	if err := s.deps.Permission.Assert(ctx, actor, ActionAttachGatewayPools, SubjectGatewayPool); err != nil {
		return err
	}
	pool, err := s.deps.Pools.FindInOrg(ctx, poolID, orgID)
	if err != nil {
		return err
	}
	if pool == nil {
		return errutil.NotFound("Gateway pool with ID %s not found", poolID)
	}
	return nil
}

// AssertGatewayBindingInOrg refuses a gateway or pool from another org.
func (s *AttachService) AssertGatewayBindingInOrg(ctx context.Context, gatewayID, gatewayPoolID, orgID string) error {
	if gatewayID != "" {
		gateway, err := s.deps.Gateways.FindInOrg(ctx, gatewayID, orgID)
		if err != nil {
			return err
		}
		if gateway == nil {
			return errutil.NotFound("Gateway with ID '%s' not found", gatewayID)
		}
	}
	if gatewayPoolID != "" {
		pool, err := s.deps.Pools.FindInOrg(ctx, gatewayPoolID, orgID)
		if err != nil {
			return err
		}
		if pool == nil {
			return errutil.NotFound("Gateway pool with ID '%s' not found", gatewayPoolID)
		}
	}
	return nil
}

// AssertIndividualGatewayAllowed refuses only a newly attached individual gateway: clients re-send
// unchanged values on every save, and resources created before the policy was enabled stay editable.
// inheritedFrom names what the gateway was copied from (such as a template).
func (s *AttachService) AssertIndividualGatewayAllowed(ctx context.Context, orgID, gatewayID, previousGatewayID, inheritedFrom string) error {
	if gatewayID == "" || gatewayID == previousGatewayID {
		return nil
	}
	required, err := s.deps.Settings.RequireGatewayPools(ctx, orgID)
	if err != nil {
		return err
	}
	if !required {
		return nil
	}
	if inheritedFrom != "" {
		return errutil.BadRequest("%s uses an individual gateway, but your organization requires resources to connect through a gateway pool. Update it to use a gateway pool, or ask an organization admin to turn off Require Gateway Pools under Organization Settings > Networking.", inheritedFrom)
	}
	return errutil.BadRequest("Your organization requires resources to connect through a gateway pool. Select a gateway pool instead of an individual gateway, or ask an organization admin to turn off Require Gateway Pools under Organization Settings > Networking.")
}

// KubernetesProxy is the gateway binding of a Kubernetes auth method's proxy.
type KubernetesProxy struct {
	GatewayID       string
	GatewayPoolID   string
	TokenReviewMode string
}

const kubernetesTokenReviewModeGateway = "gateway"

func (s *AttachService) AssertKubernetesProxyAttachable(ctx context.Context, actor *auth.Identity, proxy KubernetesProxy, previousGatewayID string) error {
	if proxy.GatewayID == "" && proxy.GatewayPoolID == "" {
		return nil
	}
	orgID := actor.OrgID.String()
	if proxy.GatewayID != "" {
		if err := s.deps.Permission.Assert(ctx, actor, ActionAttachGateways, SubjectGateway); err != nil {
			return err
		}
		// The reviewing gateway attests every login, so this mode needs one specific gateway and stays
		// usable under the org's pool requirement.
		if proxy.TokenReviewMode != kubernetesTokenReviewModeGateway {
			if err := s.AssertIndividualGatewayAllowed(ctx, orgID, proxy.GatewayID, previousGatewayID, ""); err != nil {
				return err
			}
		}
	}
	// Pools carry their own attach permission, so holding it for gateways is not sufficient.
	if proxy.GatewayPoolID != "" {
		if err := s.deps.Permission.Assert(ctx, actor, ActionAttachGatewayPools, SubjectGatewayPool); err != nil {
			return err
		}
		return assertPoolsOnPlan(ctx, s.deps.License, orgID)
	}
	return nil
}
