package service

import (
	"context"
	"fmt"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type CreatedGateway struct {
	Gateway    *models.Gateway
	AuthMethod AuthMethod
}

// Create adds a gateway that signs in with authMethod. Creations in one org queue on a lock, so
// two of them cannot both pass the gateway limit.
func (s *GatewayService) Create(ctx context.Context, actor *auth.Identity, name string, authMethod resourceauth.SetMethodInput) (*CreatedGateway, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionCreateGateways, SubjectGateway); err != nil {
		return nil, err
	}
	if authMethod.Method == resourceauthmodels.MethodKubernetes {
		// Needs the cluster preflight and the attach service, which are not ported.
		return nil, errutil.NotImplemented("Kubernetes auth for gateways and relays is not available on this server yet")
	}
	orgID := actor.OrgID.String()
	limits := s.deps.License.ResourceLimits(ctx, orgID)
	gateway, err := models.NewGateway(models.NewGatewayInput{OrgID: orgID, Name: name}, time.Now())
	if err != nil {
		return nil, err
	}
	resource := resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceGateway, ID: gateway.ID()}

	err = s.deps.Tx.Run(ctx, func(ctx context.Context, stores GatewayStores, tx *pgtx.Tx) error {
		if err := stores.Locks.CreateGateway(ctx, orgID); err != nil {
			return err
		}
		if limits.Max(licensemodels.ResourceGatewaysPerOrg) != nil {
			used, err := stores.Gateways.CountInOrgTree(ctx, actor.RootOrgID.String())
			if err != nil {
				return err
			}
			if err := limits.AssertWithin(licensemodels.ResourceGatewaysPerOrg, used, 1, func(limitMax int) string {
				return fmt.Sprintf("Your organization and its sub-organizations already have the maximum of %d gateways. Delete gateways you no longer use before creating another.", limitMax)
			}); err != nil {
				return err
			}
		}
		inserted, err := stores.Gateways.Insert(ctx, gateway)
		if err != nil {
			return err
		}
		gateway = inserted
		return s.deps.AuthBinder(tx).Bind(ctx, resource, &resourceauth.BindInput{SetMethodInput: authMethod})
	})
	if err != nil {
		return nil, err
	}
	// The bind just committed, so a lagging replica could still miss it.
	found, err := s.deps.AuthMethods.Find(ctx, gateway, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	// The legacy router answered this with a 401; kept.
	if found == nil {
		return nil, errutil.Unauthorized("Auth method missing after create")
	}
	return &CreatedGateway{Gateway: gateway, AuthMethod: *found}, nil
}
