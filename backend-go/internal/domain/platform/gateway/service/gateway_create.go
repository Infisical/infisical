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
	orgID := actor.OrgID.String()
	bind := &resourceauth.BindInput{SetMethodInput: authMethod}
	if authMethod.Method == resourceauthmodels.MethodKubernetes && authMethod.Kubernetes != nil {
		config := authMethod.Kubernetes
		// A gateway being created cannot be its own reviewer or sit in a review chain yet, so only
		// the attach check runs.
		if config.GatewayV2ID != "" || config.GatewayPoolID != "" {
			attach := KubernetesProxy{GatewayID: config.GatewayV2ID, GatewayPoolID: config.GatewayPoolID, TokenReviewMode: string(config.TokenReviewMode)}
			if err := s.deps.Attach.AssertKubernetesProxyAttachable(ctx, actor, attach, ""); err != nil {
				return nil, err
			}
		}
		if err := s.deps.Kubernetes.PreflightKubernetes(ctx, orgID, &config.KubernetesDestinationInput, s.deps.Review.ProxyResolver()); err != nil {
			return nil, err
		}
		secrets, err := s.deps.Kubernetes.EncryptKubernetesSecrets(ctx, orgID, config.CaCertificate, config.TokenReviewerJwt)
		if err != nil {
			return nil, err
		}
		bind.KubernetesSecrets = secrets
	}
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
		return s.deps.AuthBinder(tx).Bind(ctx, resource, bind)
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
