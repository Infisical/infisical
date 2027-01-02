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

// SignedSTSRequest is the signed GetCallerIdentity request a client built with its AWS credentials.
type SignedSTSRequest struct {
	HTTPRequestMethod string
	// Body and Headers are base64; Headers decodes to a JSON object.
	Body    string
	Headers string
}

// AWSSTSClient replays a signed GetCallerIdentity request to STS and returns who signed it.
type AWSSTSClient interface {
	GetCallerIdentity(ctx context.Context, req SignedSTSRequest) (models.AWSCaller, error)
}

type AWSLoginInput struct {
	IdentityID       string
	Request          SignedSTSRequest
	OrganizationSlug *string
	Client           LoginClient
}

type AWSLogin struct {
	IssuedLogin
	Auth *models.AWSAuth
}

func (s *Service) LoginAWS(ctx context.Context, in *AWSLoginInput) (*AWSLogin, error) {
	awsAuth, err := s.deps.Stores.AWS.FindByIdentityID(ctx, in.IdentityID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if awsAuth == nil {
		return nil, errutil.NotFound("AWS auth method not found for identity, did you configure AWS auth?")
	}
	issued, err := s.deps.Login.Login(ctx, &LoginInput{
		IdentityID: in.IdentityID, AuthMethod: auth.IdentityAuthMethodAWS, OrganizationSlug: in.OrganizationSlug,
		Policy: awsAuth.Policy(), Client: in.Client,
		Verify: func(ctx context.Context, identity *mi.Identity) (*VerifiedLogin, error) {
			caller, err := s.deps.AWSSTS.GetCallerIdentity(ctx, in.Request)
			if err != nil {
				return nil, err
			}
			refusal, err := awsAuth.CallerRefusal(caller)
			if err != nil {
				return nil, errutil.InternalServer("Failed to verify AWS caller").WithErrf("LoginAWS(identityId=%s): %w", in.IdentityID, err)
			}
			if refusal != nil {
				return nil, identity.LoginRefusal(refusal.Message, refusal.ReasonCode)
			}
			principal, err := models.ParseAWSPrincipalARN(caller.ARN)
			if err != nil {
				return nil, errutil.InternalServer("Failed to verify AWS caller").WithErrf("LoginAWS(identityId=%s): %w", in.IdentityID, err)
			}
			return &VerifiedLogin{IdentityAuth: map[string]any{"aws": map[string]any{
				"accountId": caller.AccountID, "arn": caller.ARN, "userId": caller.UserID,
				"partition": principal.Partition, "service": principal.Service,
				"resourceType": principal.Type, "resourceName": principal.FriendlyName,
			}}}, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &AWSLogin{IssuedLogin: *issued, Auth: awsAuth}, nil
}

type AWSAttachInput struct {
	IdentityID string
	Settings   models.AWSSettings
	Policy     PolicyInput
}

// AWSConfig is a config with the organization the change was made through.
type AWSConfig struct {
	Auth  *models.AWSAuth
	OrgID string
}

func (s *Service) AttachAWS(ctx context.Context, actor *auth.Identity, in *AWSAttachInput) (*AWSConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to add aws auth to identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if managed.has(auth.IdentityAuthMethodAWS) {
		return nil, errutil.BadRequest("Failed to add AWS Auth to already configured identity")
	}
	policy, err := s.newPolicy(ctx, managed.OrgID, in.Policy)
	if err != nil {
		return nil, err
	}
	awsAuth, err := models.NewAWSAuth(managed.Identity.ID(), policy, in.Settings, time.Now())
	if err != nil {
		return nil, err
	}
	var stored *models.AWSAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodAWS, changeAdded, func(ctx context.Context, stores Stores) error {
		stored, err = stores.AWS.Insert(ctx, awsAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &AWSConfig{Auth: stored, OrgID: managed.OrgID.String()}, nil
}

type AWSUpdateInput struct {
	IdentityID string
	Changes    models.AWSChanges
	Policy     PolicyInput
}

func (s *Service) UpdateAWS(ctx context.Context, actor *auth.Identity, in *AWSUpdateInput) (*AWSConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to update aws auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	var awsAuth *models.AWSAuth
	if managed.has(auth.IdentityAuthMethodAWS) {
		// The update is compared against the row version, so it starts from the primary's copy.
		if awsAuth, err = s.deps.Stores.AWS.FindByIdentityID(ctx, in.IdentityID, pgtx.Primary); err != nil {
			return nil, err
		}
	}
	if awsAuth == nil {
		return nil, errutil.NotFound("The identity does not have AWS Auth attached")
	}
	policy, err := s.changedPolicy(ctx, managed.OrgID, awsAuth.Policy(), in.Policy)
	if err != nil {
		return nil, err
	}
	if err := awsAuth.Update(in.Changes, policy); err != nil {
		return nil, err
	}
	var stored *models.AWSAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodAWS, changeUpdated, func(ctx context.Context, stores Stores) error {
		stored, err = stores.AWS.Update(ctx, awsAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &AWSConfig{Auth: stored, OrgID: managed.OrgID.String()}, nil
}

func (s *Service) GetAWS(ctx context.Context, actor *auth.Identity, identityID string) (*AWSConfig, error) {
	managed, err := s.assertCanAccess(ctx, actor, identityID, ActionRead)
	if err != nil {
		return nil, err
	}
	var awsAuth *models.AWSAuth
	if managed.has(auth.IdentityAuthMethodAWS) {
		if awsAuth, err = s.deps.Stores.AWS.FindByIdentityID(ctx, identityID, pgtx.Replica); err != nil {
			return nil, err
		}
	}
	if awsAuth == nil {
		return nil, errutil.BadRequest("The identity does not have AWS Auth attached")
	}
	return &AWSConfig{Auth: awsAuth, OrgID: managed.OrgID.String()}, nil
}

func (s *Service) RevokeAWS(ctx context.Context, actor *auth.Identity, identityID string) (*AWSConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, identityID, ActionRevokeAuth, "Failed to revoke aws auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if !managed.has(auth.IdentityAuthMethodAWS) {
		return nil, errutil.BadRequest("The identity does not have aws auth")
	}
	var deleted *models.AWSAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodAWS, changeRemoved, func(ctx context.Context, stores Stores) error {
		if deleted, err = stores.AWS.DeleteByIdentityID(ctx, identityID); err != nil {
			return err
		}
		if deleted == nil {
			return errutil.BadRequest("The identity does not have aws auth")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &AWSConfig{Auth: deleted, OrgID: managed.OrgID.String()}, nil
}
