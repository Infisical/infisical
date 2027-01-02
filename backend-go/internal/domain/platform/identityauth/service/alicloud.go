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

// AliCloudSignedRequest is the STS GetCallerIdentity request the caller signed with its RAM
// credentials: exactly the parameters the signature covers.
type AliCloudSignedRequest struct {
	Action           string
	Format           string
	Version          string
	AccessKeyID      string
	SignatureMethod  string
	Timestamp        string
	SignatureVersion string
	SignatureNonce   string
	Signature        string
}

// AliCloudSTSClient replays the signed request against Alibaba Cloud STS, which answers with the
// RAM principal that signed it.
type AliCloudSTSClient interface {
	GetCallerIdentity(ctx context.Context, identityID string, req *AliCloudSignedRequest) (models.AliCloudCaller, error)
}

type AliCloudLoginInput struct {
	IdentityID       string
	Request          AliCloudSignedRequest
	OrganizationSlug *string
	Client           LoginClient
}

type AliCloudLogin struct {
	IssuedLogin
	Auth *models.AliCloudAuth
}

func (s *Service) LoginAliCloud(ctx context.Context, in *AliCloudLoginInput) (*AliCloudLogin, error) {
	aliCloudAuth, err := s.deps.Stores.AliCloud.FindByIdentityID(ctx, in.IdentityID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if aliCloudAuth == nil {
		return nil, errutil.NotFound("Alibaba Cloud auth method not found for identity, did you configure Alibaba Cloud auth?")
	}
	issued, err := s.deps.Login.Login(ctx, &LoginInput{
		IdentityID: in.IdentityID, AuthMethod: auth.IdentityAuthMethodAliCloud, OrganizationSlug: in.OrganizationSlug,
		Policy: aliCloudAuth.Policy(), Client: in.Client,
		Verify: func(ctx context.Context, identity *mi.Identity) (*VerifiedLogin, error) {
			caller, err := s.deps.AliCloudSTS.GetCallerIdentity(ctx, in.IdentityID, &in.Request)
			if err != nil {
				return nil, err
			}
			if refusal := aliCloudAuth.CallerRefusal(caller); refusal != nil {
				return nil, identity.LoginRefusal(refusal.Message, refusal.ReasonCode)
			}
			return &VerifiedLogin{}, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &AliCloudLogin{IssuedLogin: *issued, Auth: aliCloudAuth}, nil
}

// AliCloudConfig is a config with the organization the change was made through.
type AliCloudConfig struct {
	Auth  *models.AliCloudAuth
	OrgID string
}

type AliCloudAttachInput struct {
	IdentityID  string
	AllowedARNs string
	Policy      PolicyInput
}

func (s *Service) AttachAliCloud(ctx context.Context, actor *auth.Identity, in *AliCloudAttachInput) (*AliCloudConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to add Alibaba Cloud auth to identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if managed.has(auth.IdentityAuthMethodAliCloud) {
		return nil, errutil.BadRequest("Failed to add Alibaba Cloud Auth to already configured identity")
	}
	policy, err := s.newPolicy(ctx, managed.OrgID, in.Policy)
	if err != nil {
		return nil, err
	}
	aliCloudAuth := models.NewAliCloudAuth(managed.Identity.ID(), policy, in.AllowedARNs, time.Now())
	var stored *models.AliCloudAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodAliCloud, changeAdded, func(ctx context.Context, stores Stores) error {
		stored, err = stores.AliCloud.Insert(ctx, aliCloudAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &AliCloudConfig{Auth: stored, OrgID: managed.OrgID.String()}, nil
}

type AliCloudUpdateInput struct {
	IdentityID  string
	AllowedARNs string
	Policy      PolicyInput
}

func (s *Service) UpdateAliCloud(ctx context.Context, actor *auth.Identity, in *AliCloudUpdateInput) (*AliCloudConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to update Alibaba Cloud auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	var aliCloudAuth *models.AliCloudAuth
	if managed.has(auth.IdentityAuthMethodAliCloud) {
		// The update is compared against the row version, so it starts from the primary's copy.
		if aliCloudAuth, err = s.deps.Stores.AliCloud.FindByIdentityID(ctx, in.IdentityID, pgtx.Primary); err != nil {
			return nil, err
		}
	}
	if aliCloudAuth == nil {
		return nil, errutil.NotFound("The identity does not have Alibaba Cloud Auth attached")
	}
	policy, err := s.changedPolicy(ctx, managed.OrgID, aliCloudAuth.Policy(), in.Policy)
	if err != nil {
		return nil, err
	}
	aliCloudAuth.Update(in.AllowedARNs, policy)
	var stored *models.AliCloudAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodAliCloud, changeUpdated, func(ctx context.Context, stores Stores) error {
		stored, err = stores.AliCloud.Update(ctx, aliCloudAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &AliCloudConfig{Auth: stored, OrgID: managed.OrgID.String()}, nil
}

func (s *Service) GetAliCloud(ctx context.Context, actor *auth.Identity, identityID string) (*AliCloudConfig, error) {
	managed, err := s.assertCanAccess(ctx, actor, identityID, ActionRead)
	if err != nil {
		return nil, err
	}
	var aliCloudAuth *models.AliCloudAuth
	if managed.has(auth.IdentityAuthMethodAliCloud) {
		if aliCloudAuth, err = s.deps.Stores.AliCloud.FindByIdentityID(ctx, identityID, pgtx.Replica); err != nil {
			return nil, err
		}
	}
	if aliCloudAuth == nil {
		return nil, errutil.BadRequest("The identity does not have Alibaba Cloud Auth attached")
	}
	return &AliCloudConfig{Auth: aliCloudAuth, OrgID: managed.OrgID.String()}, nil
}

func (s *Service) RevokeAliCloud(ctx context.Context, actor *auth.Identity, identityID string) (*AliCloudConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, identityID, ActionRevokeAuth, "Failed to revoke Alibaba Cloud auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if !managed.has(auth.IdentityAuthMethodAliCloud) {
		return nil, errutil.BadRequest("The identity does not have Alibaba Cloud auth")
	}
	var deleted *models.AliCloudAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodAliCloud, changeRemoved, func(ctx context.Context, stores Stores) error {
		if deleted, err = stores.AliCloud.DeleteByIdentityID(ctx, identityID); err != nil {
			return err
		}
		if deleted == nil {
			return errutil.BadRequest("The identity does not have Alibaba Cloud auth")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &AliCloudConfig{Auth: deleted, OrgID: managed.OrgID.String()}, nil
}
