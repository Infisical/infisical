package service

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// AzureTokenVerifier verifies a managed identity token against the tenant's signing keys and the
// configured resource, and returns the tenant and service principal it names.
type AzureTokenVerifier interface {
	VerifyToken(ctx context.Context, tenantID, resource, jwt string) (models.AzureCaller, error)
}

type AzureLoginInput struct {
	IdentityID       string
	JWT              string
	OrganizationSlug *string
	Client           LoginClient
}

type AzureLogin struct {
	IssuedLogin
	Auth *models.AzureAuth
}

func (s *Service) LoginAzure(ctx context.Context, in AzureLoginInput) (*AzureLogin, error) {
	azureAuth, err := s.deps.Stores.Azure.FindByIdentityID(ctx, in.IdentityID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if azureAuth == nil {
		return nil, errutil.NotFound("Azure auth method not found for identity, did you configure Azure Auth?")
	}
	issued, err := s.deps.Login.Login(ctx, &LoginInput{
		IdentityID: in.IdentityID, AuthMethod: auth.IdentityAuthMethodAzure, OrganizationSlug: in.OrganizationSlug,
		Policy: azureAuth.Policy(), Client: in.Client,
		Verify: func(ctx context.Context, identity *mi.Identity) (*VerifiedLogin, error) {
			caller, err := s.deps.Azure.VerifyToken(ctx, azureAuth.TenantID(), azureAuth.Resource(), in.JWT)
			if err != nil {
				return nil, err
			}
			if refusal := azureAuth.CallerRefusal(caller); refusal != nil {
				return nil, identity.LoginRefusal(refusal.Message, refusal.ReasonCode)
			}
			return &VerifiedLogin{}, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &AzureLogin{IssuedLogin: *issued, Auth: azureAuth}, nil
}

// AzureConfig is a config with the organization the change was made through.
type AzureConfig struct {
	Auth  *models.AzureAuth
	OrgID string
}

type AzureAttachInput struct {
	IdentityID string
	Settings   models.AzureSettings
	Policy     PolicyInput
}

func (s *Service) AttachAzure(ctx context.Context, actor *auth.Identity, in *AzureAttachInput) (*AzureConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to add azure auth to identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if managed.has(auth.IdentityAuthMethodAzure) {
		return nil, errutil.BadRequest("Failed to add Azure Auth to already configured identity")
	}
	policy, err := s.newPolicy(ctx, managed.OrgID, in.Policy)
	if err != nil {
		return nil, err
	}
	azureAuth := models.NewAzureAuth(managed.Identity.ID(), policy, in.Settings, time.Now())
	var stored *models.AzureAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodAzure, changeAdded, func(ctx context.Context, stores Stores) error {
		stored, err = stores.Azure.Insert(ctx, azureAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &AzureConfig{Auth: stored, OrgID: managed.OrgID.String()}, nil
}

type AzureUpdateInput struct {
	IdentityID string
	Changes    models.AzureChanges
	Policy     PolicyInput
}

func (s *Service) UpdateAzure(ctx context.Context, actor *auth.Identity, in *AzureUpdateInput) (*AzureConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to update azure auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	var azureAuth *models.AzureAuth
	if managed.has(auth.IdentityAuthMethodAzure) {
		// The update is compared against the row version, so it starts from the primary's copy.
		if azureAuth, err = s.deps.Stores.Azure.FindByIdentityID(ctx, in.IdentityID, pgtx.Primary); err != nil {
			return nil, err
		}
	}
	if azureAuth == nil {
		return nil, errutil.BadRequest("Failed to update Azure Auth")
	}
	policy, err := s.changedPolicy(ctx, managed.OrgID, azureAuth.Policy(), in.Policy)
	if err != nil {
		return nil, err
	}
	azureAuth.Update(in.Changes, policy)
	var stored *models.AzureAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodAzure, changeUpdated, func(ctx context.Context, stores Stores) error {
		stored, err = stores.Azure.Update(ctx, azureAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &AzureConfig{Auth: stored, OrgID: managed.OrgID.String()}, nil
}

func (s *Service) GetAzure(ctx context.Context, actor *auth.Identity, identityID string) (*AzureConfig, error) {
	managed, err := s.assertCanAccess(ctx, actor, identityID, ActionRead)
	if err != nil {
		return nil, err
	}
	var azureAuth *models.AzureAuth
	if managed.has(auth.IdentityAuthMethodAzure) {
		if azureAuth, err = s.deps.Stores.Azure.FindByIdentityID(ctx, identityID, pgtx.Replica); err != nil {
			return nil, err
		}
	}
	if azureAuth == nil {
		return nil, errutil.BadRequest("The identity does not have Azure Auth attached")
	}
	return &AzureConfig{Auth: azureAuth, OrgID: managed.OrgID.String()}, nil
}

func (s *Service) RevokeAzure(ctx context.Context, actor *auth.Identity, identityID string) (*AzureConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, identityID, ActionRevokeAuth, "Failed to revoke azure auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if !managed.has(auth.IdentityAuthMethodAzure) {
		return nil, errutil.BadRequest("The identity does not have azure auth")
	}
	var deleted *models.AzureAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodAzure, changeRemoved, func(ctx context.Context, stores Stores) error {
		if deleted, err = stores.Azure.DeleteByIdentityID(ctx, identityID); err != nil {
			return err
		}
		if deleted == nil {
			return errutil.BadRequest("The identity does not have azure auth")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &AzureConfig{Auth: deleted, OrgID: managed.OrgID.String()}, nil
}
