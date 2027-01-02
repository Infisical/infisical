package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// GCPTokenVerifier verifies a GCE ID token or a service account signed JWT that was minted for
// audience, and returns who it proves.
type GCPTokenVerifier interface {
	VerifyToken(ctx context.Context, authType models.GCPAuthType, audience, jwt string) (models.GCPCaller, error)
}

type GCPLoginInput struct {
	IdentityID       string
	JWT              string
	OrganizationSlug *string
	Client           LoginClient
}

type GCPLogin struct {
	IssuedLogin
	Auth *models.GCPAuth
}

func (s *Service) LoginGCP(ctx context.Context, in GCPLoginInput) (*GCPLogin, error) {
	gcpAuth, err := s.deps.Stores.GCP.FindByIdentityID(ctx, in.IdentityID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if gcpAuth == nil {
		return nil, errutil.NotFound("GCP auth method not found for identity, did you configure GCP auth?")
	}
	issued, err := s.deps.Login.Login(ctx, &LoginInput{
		IdentityID: in.IdentityID, AuthMethod: auth.IdentityAuthMethodGCP, OrganizationSlug: in.OrganizationSlug,
		Policy: gcpAuth.Policy(), Client: in.Client,
		Verify: func(ctx context.Context, identity *mi.Identity) (*VerifiedLogin, error) {
			if !gcpAuth.HasTrustBinding() {
				s.logger.WarnContext(ctx, "GCP Auth Login: identity has no trust binding, allowing", slog.Any("identityId", in.IdentityID))
			}
			// The token must have been minted for this identity.
			caller, err := s.deps.GCP.VerifyToken(ctx, gcpAuth.Type(), in.IdentityID, in.JWT)
			if err != nil {
				return nil, err
			}
			if refusal := gcpAuth.CallerRefusal(caller); refusal != nil {
				return nil, identity.LoginRefusal(refusal.Message, refusal.ReasonCode)
			}
			return &VerifiedLogin{}, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &GCPLogin{IssuedLogin: *issued, Auth: gcpAuth}, nil
}

// GCPConfig is a config with the organization the change was made through.
type GCPConfig struct {
	Auth  *models.GCPAuth
	OrgID string
}

type GCPAttachInput struct {
	IdentityID string
	Settings   models.GCPSettings
	Policy     PolicyInput
}

func (s *Service) AttachGCP(ctx context.Context, actor *auth.Identity, in *GCPAttachInput) (*GCPConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to add gcp auth to identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if managed.has(auth.IdentityAuthMethodGCP) {
		return nil, errutil.BadRequest("Failed to add GCP Auth to already configured identity")
	}
	policy, err := s.newPolicy(ctx, managed.OrgID, in.Policy)
	if err != nil {
		return nil, err
	}
	gcpAuth, err := models.NewGCPAuth(managed.Identity.ID(), policy, in.Settings, time.Now())
	if err != nil {
		return nil, err
	}
	var stored *models.GCPAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodGCP, changeAdded, func(ctx context.Context, stores Stores) error {
		stored, err = stores.GCP.Insert(ctx, gcpAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &GCPConfig{Auth: stored, OrgID: managed.OrgID.String()}, nil
}

type GCPUpdateInput struct {
	IdentityID string
	Changes    models.GCPChanges
	Policy     PolicyInput
}

func (s *Service) UpdateGCP(ctx context.Context, actor *auth.Identity, in *GCPUpdateInput) (*GCPConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to update gcp auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	var gcpAuth *models.GCPAuth
	if managed.has(auth.IdentityAuthMethodGCP) {
		// The update is compared against the row version, so it starts from the primary's copy.
		if gcpAuth, err = s.deps.Stores.GCP.FindByIdentityID(ctx, in.IdentityID, pgtx.Primary); err != nil {
			return nil, err
		}
	}
	if gcpAuth == nil {
		return nil, errutil.BadRequest("Failed to update GCP Auth")
	}
	if err := gcpAuth.AssertUpdateKeepsTrustBinding(in.Changes); err != nil {
		return nil, err
	}
	policy, err := s.changedPolicy(ctx, managed.OrgID, gcpAuth.Policy(), in.Policy)
	if err != nil {
		return nil, err
	}
	if err := gcpAuth.Update(in.Changes, policy); err != nil {
		return nil, err
	}
	var stored *models.GCPAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodGCP, changeUpdated, func(ctx context.Context, stores Stores) error {
		stored, err = stores.GCP.Update(ctx, gcpAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &GCPConfig{Auth: stored, OrgID: managed.OrgID.String()}, nil
}

func (s *Service) GetGCP(ctx context.Context, actor *auth.Identity, identityID string) (*GCPConfig, error) {
	managed, err := s.assertCanAccess(ctx, actor, identityID, ActionRead)
	if err != nil {
		return nil, err
	}
	var gcpAuth *models.GCPAuth
	if managed.has(auth.IdentityAuthMethodGCP) {
		if gcpAuth, err = s.deps.Stores.GCP.FindByIdentityID(ctx, identityID, pgtx.Replica); err != nil {
			return nil, err
		}
	}
	if gcpAuth == nil {
		return nil, errutil.BadRequest("The identity does not have GCP Auth attached")
	}
	return &GCPConfig{Auth: gcpAuth, OrgID: managed.OrgID.String()}, nil
}

func (s *Service) RevokeGCP(ctx context.Context, actor *auth.Identity, identityID string) (*GCPConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, identityID, ActionRevokeAuth, "Failed to revoke gcp auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if !managed.has(auth.IdentityAuthMethodGCP) {
		return nil, errutil.BadRequest("The identity does not have gcp auth")
	}
	var deleted *models.GCPAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodGCP, changeRemoved, func(ctx context.Context, stores Stores) error {
		if deleted, err = stores.GCP.DeleteByIdentityID(ctx, identityID); err != nil {
			return err
		}
		if deleted == nil {
			return errutil.BadRequest("The identity does not have gcp auth")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &GCPConfig{Auth: deleted, OrgID: managed.OrgID.String()}, nil
}
