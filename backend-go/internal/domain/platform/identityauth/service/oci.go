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

// OCISignedHeaders are the headers of the GetUser request the caller signed with its user API
// key. Date or XDate is set, whichever the signature covers.
type OCISignedHeaders struct {
	Authorization string
	Host          string
	XDate         *string
	Date          *string
}

// OCIIdentityClient replays the signed GetUser request against the OCI Identity endpoint the
// headers name, which answers with the user.
type OCIIdentityClient interface {
	GetUser(ctx context.Context, identityID, userOCID string, headers OCISignedHeaders) (models.OCICaller, error)
}

type OCILoginInput struct {
	IdentityID       string
	UserOCID         string
	Headers          OCISignedHeaders
	OrganizationSlug *string
	Client           LoginClient
}

type OCILogin struct {
	IssuedLogin
	Auth *models.OCIAuth
}

func (s *Service) LoginOCI(ctx context.Context, in *OCILoginInput) (*OCILogin, error) {
	ociAuth, err := s.deps.Stores.OCI.FindByIdentityID(ctx, in.IdentityID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if ociAuth == nil {
		return nil, errutil.NotFound("OCI auth method not found for identity, did you configure OCI auth?")
	}
	issued, err := s.deps.Login.Login(ctx, &LoginInput{
		IdentityID: in.IdentityID, AuthMethod: auth.IdentityAuthMethodOCI, OrganizationSlug: in.OrganizationSlug,
		Policy: ociAuth.Policy(), Client: in.Client,
		Verify: func(ctx context.Context, identity *mi.Identity) (*VerifiedLogin, error) {
			if !models.IsOCIIdentityHost(in.Headers.Host) {
				return nil, errutil.BadRequest("Invalid OCI host format. Expected format: identity.<region>.oraclecloud.com")
			}
			signer := models.OCISignerUserOCID(in.Headers.Authorization)
			if signer == "" {
				return nil, errutil.BadRequest("Invalid OCI signature: the authorization header must be signed by an OCI user API key (keyId in the form <tenancy-ocid>/<user-ocid>/<fingerprint>).")
			}
			// Checked before the call so a request signed by one user cannot be presented as another.
			if signer != in.UserOCID {
				return nil, identity.LoginRefusal("Access denied: the OCI user that signed the request does not match the provided user OCID.", "signer_mismatch")
			}
			caller, err := s.deps.OCIIdentity.GetUser(ctx, identity.ID().String(), in.UserOCID, in.Headers)
			if err != nil {
				return nil, err
			}
			if refusal := ociAuth.CallerRefusal(caller); refusal != nil {
				return nil, identity.LoginRefusal(refusal.Message, refusal.ReasonCode)
			}
			return &VerifiedLogin{}, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &OCILogin{IssuedLogin: *issued, Auth: ociAuth}, nil
}

// OCIConfig is a config with the organization the change was made through.
type OCIConfig struct {
	Auth  *models.OCIAuth
	OrgID string
}

type OCIAttachInput struct {
	IdentityID string
	Settings   models.OCISettings
	Policy     PolicyInput
}

func (s *Service) AttachOCI(ctx context.Context, actor *auth.Identity, in *OCIAttachInput) (*OCIConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to add OCI auth to identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if managed.has(auth.IdentityAuthMethodOCI) {
		return nil, errutil.BadRequest("Failed to add OCI Auth to already configured identity")
	}
	policy, err := s.newPolicy(ctx, managed.OrgID, in.Policy)
	if err != nil {
		return nil, err
	}
	ociAuth := models.NewOCIAuth(managed.Identity.ID(), policy, in.Settings, time.Now())
	var stored *models.OCIAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodOCI, changeAdded, func(ctx context.Context, stores Stores) error {
		stored, err = stores.OCI.Insert(ctx, ociAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &OCIConfig{Auth: stored, OrgID: managed.OrgID.String()}, nil
}

type OCIUpdateInput struct {
	IdentityID string
	Settings   models.OCISettings
	Policy     PolicyInput
}

func (s *Service) UpdateOCI(ctx context.Context, actor *auth.Identity, in *OCIUpdateInput) (*OCIConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to update OCI auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	var ociAuth *models.OCIAuth
	if managed.has(auth.IdentityAuthMethodOCI) {
		// The update is compared against the row version, so it starts from the primary's copy.
		if ociAuth, err = s.deps.Stores.OCI.FindByIdentityID(ctx, in.IdentityID, pgtx.Primary); err != nil {
			return nil, err
		}
	}
	if ociAuth == nil {
		return nil, errutil.NotFound("The identity does not have OCI Auth attached")
	}
	policy, err := s.changedPolicy(ctx, managed.OrgID, ociAuth.Policy(), in.Policy)
	if err != nil {
		return nil, err
	}
	ociAuth.Update(in.Settings, policy)
	var stored *models.OCIAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodOCI, changeUpdated, func(ctx context.Context, stores Stores) error {
		stored, err = stores.OCI.Update(ctx, ociAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &OCIConfig{Auth: stored, OrgID: managed.OrgID.String()}, nil
}

func (s *Service) GetOCI(ctx context.Context, actor *auth.Identity, identityID string) (*OCIConfig, error) {
	managed, err := s.assertCanAccess(ctx, actor, identityID, ActionRead)
	if err != nil {
		return nil, err
	}
	var ociAuth *models.OCIAuth
	if managed.has(auth.IdentityAuthMethodOCI) {
		if ociAuth, err = s.deps.Stores.OCI.FindByIdentityID(ctx, identityID, pgtx.Replica); err != nil {
			return nil, err
		}
	}
	if ociAuth == nil {
		return nil, errutil.BadRequest("The identity does not have OCI Auth attached")
	}
	return &OCIConfig{Auth: ociAuth, OrgID: managed.OrgID.String()}, nil
}

func (s *Service) RevokeOCI(ctx context.Context, actor *auth.Identity, identityID string) (*OCIConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, identityID, ActionRevokeAuth, "Failed to revoke OCI auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if !managed.has(auth.IdentityAuthMethodOCI) {
		return nil, errutil.BadRequest("The identity does not have OCI auth")
	}
	var deleted *models.OCIAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodOCI, changeRemoved, func(ctx context.Context, stores Stores) error {
		if deleted, err = stores.OCI.DeleteByIdentityID(ctx, identityID); err != nil {
			return err
		}
		if deleted == nil {
			return errutil.BadRequest("The identity does not have OCI auth")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &OCIConfig{Auth: deleted, OrgID: managed.OrgID.String()}, nil
}
