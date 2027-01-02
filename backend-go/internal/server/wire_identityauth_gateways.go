package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	identityauthservice "github.com/infisical/api/internal/domain/platform/identityauth/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	resourcek8s "github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

// identityAuthGatewayDirectory reads gateways, gateway pools and the org's gateway policy for the
// attach-time checks of Kubernetes auth and its templates.
// TODO(port): gateway - read through the gateway domain's read and attach services once they exist.
type identityAuthGatewayDirectory struct{ db pg.DB }

func (d identityAuthGatewayDirectory) exists(ctx context.Context, table, orgID, id string) (bool, error) {
	parsedID, err := uuid.Parse(id)
	if err != nil {
		return false, nil //nolint:nilerr // an id that is not a UUID names no row
	}
	parsedOrgID, err := uuid.Parse(orgID)
	if err != nil {
		return false, nil //nolint:nilerr // an org id that is not a UUID names no org
	}
	var found bool
	err = d.db.Replica().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM `+table+` WHERE id = @id AND "orgId" = @orgId)`,
		pgx.NamedArgs{"id": parsedID, "orgId": parsedOrgID}).Scan(&found)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find gateway").WithErrf("identityAuthGatewayDirectory.exists(table=%s, id=%s): %w", table, id, err)
	}
	return found, nil
}

func (d identityAuthGatewayDirectory) GatewayExists(ctx context.Context, orgID, gatewayID string) (bool, error) {
	return d.exists(ctx, "gateways_v2", orgID, gatewayID)
}

func (d identityAuthGatewayDirectory) PoolExists(ctx context.Context, orgID, poolID string) (bool, error) {
	return d.exists(ctx, "gateway_pools", orgID, poolID)
}

// AssertIndividualGatewayAllowed refuses a newly attached individual gateway when the org requires
// gateway pools. Keeping the gateway a resource already has stays allowed, since clients re-send
// unchanged values on every save.
func (d identityAuthGatewayDirectory) AssertIndividualGatewayAllowed(ctx context.Context, orgID string, gatewayID, previousGatewayID *string, inheritedFrom string) error {
	if gatewayID == nil || *gatewayID == "" || (previousGatewayID != nil && *gatewayID == *previousGatewayID) {
		return nil
	}
	parsedOrgID, err := uuid.Parse(orgID)
	if err != nil {
		return nil //nolint:nilerr // an org id that is not a UUID has no settings
	}
	var requirePools bool
	err = d.db.Replica().QueryRow(ctx, `SELECT "requireGatewayPools" FROM organizations WHERE id = @orgId`,
		pgx.NamedArgs{"orgId": parsedOrgID}).Scan(&requirePools)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return errutil.DatabaseErr("Failed to load organization").WithErrf("identityAuthGatewayDirectory.AssertIndividualGatewayAllowed(orgId=%s): %w", orgID, err)
	}
	if !requirePools {
		return nil
	}
	if inheritedFrom != "" {
		return errutil.BadRequest("%s uses an individual gateway, but your organization requires resources to connect through a gateway pool. Update it to use a gateway pool, or ask an organization admin to turn off Require Gateway Pools under Organization Settings > Networking.", inheritedFrom)
	}
	return errutil.BadRequest("Your organization requires resources to connect through a gateway pool. Select a gateway pool instead of an individual gateway, or ask an organization admin to turn off Require Gateway Pools under Organization Settings > Networking.")
}

// identityAuthTemplateGateways answers the template service's gateway checks.
type identityAuthTemplateGateways struct{ directory identityAuthGatewayDirectory }

func (g identityAuthTemplateGateways) AssertIndividualGatewayAllowed(ctx context.Context, orgID string, gatewayID, previousGatewayID *string) error {
	return g.directory.AssertIndividualGatewayAllowed(ctx, orgID, gatewayID, previousGatewayID, "")
}

func (g identityAuthTemplateGateways) GatewayExists(ctx context.Context, orgID, gatewayID string) (bool, error) {
	return g.directory.GatewayExists(ctx, orgID, gatewayID)
}

func (g identityAuthTemplateGateways) PoolExists(ctx context.Context, orgID, poolID string) (bool, error) {
	return g.directory.PoolExists(ctx, orgID, poolID)
}

const identityAuthGatewayUnavailable = "Routing Kubernetes auth through a gateway is not available on this server yet"

// identityAuthGateways runs the attach-time checks of gateway-routed Kubernetes auth. Reaching the
// cluster through a gateway needs the gateway tunnel, which is refused until the gateway domain is
// ported.
// TODO(port): gateway - healthy-member selection and the gateway HTTP transport.
type identityAuthGateways struct {
	w           *Wiring
	directory   identityAuthGatewayDirectory
	permissions identityAuthTemplatePermissions
}

func (g identityAuthGateways) plan(ctx context.Context, orgID string) *licensemodels.Plan {
	return Resolve[*licenseservice.Service](g.w, licenseServiceName).GetPlan(ctx, orgID)
}

func (g identityAuthGateways) AssertGatewayAttachable(ctx context.Context, actor *auth.Identity, gatewayID uuid.UUID, attach identityauthservice.KubernetesGatewayAttach) error {
	if !g.plan(ctx, attach.OrgID).Has(licensemodels.FeatureGateway) {
		return errutil.BadRequest("Your current plan does not support gateway usage with identity k8s auth. Please upgrade your plan or contact Infisical Sales for assistance.")
	}
	found, err := g.directory.GatewayExists(ctx, attach.OrgID, gatewayID.String())
	if err != nil {
		return err
	}
	if !found {
		return errutil.NotFound("Gateway with ID '%s' was not found. It was either deleted, or created on the legacy gateway system, which is no longer supported. Deploy a new gateway under Organization Settings > Networking and select it on this resource, or remove the gateway to connect directly.", gatewayID)
	}
	if attach.InheritedFrom == "" {
		if err := g.permissions.assert(ctx, actor, attach.OrgID, orgSubjectGateway, "attach-gateways"); err != nil {
			return err
		}
	}
	id := gatewayID.String()
	var previous *string
	if attach.PreviousGatewayID != nil {
		p := attach.PreviousGatewayID.String()
		previous = &p
	}
	return g.directory.AssertIndividualGatewayAllowed(ctx, attach.OrgID, &id, previous, attach.InheritedFrom)
}

func (g identityAuthGateways) AssertPoolAttachable(ctx context.Context, actor *auth.Identity, poolID uuid.UUID, attach identityauthservice.KubernetesGatewayAttach) error {
	if !g.plan(ctx, attach.OrgID).Has(licensemodels.FeatureGatewayPool) {
		return errutil.BadRequest("Your current plan does not support gateway pools. Please upgrade to an Enterprise plan.")
	}
	if attach.InheritedFrom == "" {
		if err := g.permissions.assert(ctx, actor, attach.OrgID, orgSubjectGatewayPool, "attach-gateway-pools"); err != nil {
			return err
		}
	}
	found, err := g.directory.PoolExists(ctx, attach.OrgID, poolID.String())
	if err != nil {
		return err
	}
	if !found {
		return errutil.NotFound("Gateway pool with ID %s not found", poolID)
	}
	return nil
}

func (identityAuthGateways) PickHealthyGateway(context.Context, uuid.UUID) (uuid.UUID, error) {
	return uuid.Nil, errutil.NotImplemented(identityAuthGatewayUnavailable)
}

func (identityAuthGateways) Target(identityauthservice.KubernetesGatewayRoute) resourcek8s.Target {
	return resourcek8s.Target{
		Name: "gateway",
		Executor: func(context.Context, string, string, any, map[string]string) (*resourcek8s.Response, error) {
			return nil, errutil.NotImplemented(identityAuthGatewayUnavailable)
		},
	}
}
