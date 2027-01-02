package service

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type OIDCVerifyInput struct {
	IdentityID   string
	DiscoveryURL string
	// CACert, when set, is the only certificate authority trusted for the provider's endpoints.
	CACert      string
	BoundIssuer string
	Token       string
}

// OIDCTokenVerifier checks an ID token against the provider's published keys and the bound issuer
// and returns its claims. A token it refuses is a *JWTRefusal.
type OIDCTokenVerifier interface {
	Verify(ctx context.Context, in *OIDCVerifyInput) (map[string]any, error)
}

// OIDCTemplateFields are the identity provider settings an OIDC auth template supplies.
type OIDCTemplateFields struct {
	ID             uuid.UUID
	Name           string
	DiscoveryURL   string
	BoundIssuer    string
	BoundAudiences string
	CACert         string
	// UpdatedAt is the version that was read; linking refuses a template changed since.
	UpdatedAt time.Time
}

// OIDCTemplates resolves the auth templates a config can be linked to. Auth templates are an
// enterprise feature owned by another unit.
type OIDCTemplates interface {
	// ResolveForLink checks the actor may attach the template and returns its settings.
	ResolveForLink(ctx context.Context, actor *auth.Identity, orgID string, templateID uuid.UUID) (*OIDCTemplateFields, error)
	// FindName is empty when the template is gone.
	FindName(ctx context.Context, orgID string, templateID uuid.UUID) (string, error)
}

type OIDCLoginInput struct {
	IdentityID       string
	JWT              string
	OrganizationSlug *string
}

type OIDCLogin struct {
	IssuedLogin
	Auth *models.OIDCAuth
	// Claims are the verified token's claims, for the login audit log.
	Claims map[string]any
}

func (s *Service) LoginOIDC(ctx context.Context, in OIDCLoginInput) (*OIDCLogin, error) {
	oidcAuth, err := s.deps.Stores.OIDC.FindByIdentityID(ctx, in.IdentityID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if oidcAuth == nil {
		return nil, errutil.NotFound("OIDC auth method not found for identity, did you configure OIDC auth?")
	}
	var claims map[string]any
	issued, err := s.deps.Login.Login(ctx, &LoginInput{
		IdentityID: in.IdentityID, AuthMethod: auth.IdentityAuthMethodOIDC, OrganizationSlug: in.OrganizationSlug,
		Policy: oidcAuth.Policy(),
		Verify: func(ctx context.Context, identity *mi.Identity) (*VerifiedLogin, error) {
			cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, identity.OrgID())
			if err != nil {
				return nil, err
			}
			caCert, err := decryptOptional(cipher, oidcAuth.EncryptedCACertificate())
			if err != nil {
				return nil, err
			}
			claims, err = s.deps.OIDC.Verify(ctx, &OIDCVerifyInput{
				IdentityID: identity.ID(), DiscoveryURL: oidcAuth.DiscoveryURL(), CACert: caCert,
				BoundIssuer: oidcAuth.BoundIssuer(), Token: in.JWT,
			})
			if err != nil {
				var refused *JWTRefusal
				if errors.As(err, &refused) {
					return nil, identity.LoginRefusal(refused.Message, refused.ReasonCode, "")
				}
				return nil, err
			}
			if refusal := oidcAuth.ClaimsRefusal(claims); refusal != nil {
				if refusal.Forbidden {
					return nil, errutil.Forbidden("%s", refusal.Message).WithName("PermissionDenied")
				}
				return nil, identity.LoginRefusal(refusal.Message, refusal.ReasonCode, "")
			}
			metadata, refusal := oidcAuth.MapClaimMetadata(claims)
			if refusal != nil {
				return nil, identity.LoginRefusal(refusal.Message, refusal.ReasonCode, "")
			}
			return &VerifiedLogin{IdentityAuth: mi.IdentityAuthDetails{OIDC: &auth.AuthOIDC{Claims: metadata}}}, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &OIDCLogin{IssuedLogin: *issued, Auth: oidcAuth, Claims: claims}, nil
}

// decryptOptional is empty for a column that was never written.
func decryptOptional(cipher Cipher, cipherText []byte) (string, error) {
	if len(cipherText) == 0 {
		return "", nil
	}
	plain, err := cipher.Decrypt(cipherText)
	return string(plain), err
}

// OIDCConfig is a config with its CA certificate in the clear, the organization it was reached
// through and the name of its linked template.
type OIDCConfig struct {
	Auth         *models.OIDCAuth
	OrgID        string
	CACert       string
	TemplateName string
}

// OIDCAttachInput: the four provider settings are nil when a template supplies them.
type OIDCAttachInput struct {
	IdentityID           string
	TemplateID           *uuid.UUID
	DiscoveryURL         *string
	CACert               *string
	BoundIssuer          *string
	BoundAudiences       *string
	BoundClaims          map[string]string
	ClaimMetadataMapping map[string]string
	BoundSubject         string
	Policy               PolicyInput
}

func (s *Service) AttachOIDC(ctx context.Context, actor *auth.Identity, in *OIDCAttachInput) (*OIDCConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to add oidc auth to identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if managed.has(auth.IdentityAuthMethodOIDC) {
		return nil, errutil.BadRequest("Failed to add OIDC Auth to already configured identity")
	}
	policy, err := s.newPolicy(ctx, managed.OrgID, in.Policy)
	if err != nil {
		return nil, err
	}

	var template *OIDCTemplateFields
	discoveryURL, issuer, audiences, caCert := orEmpty(in.DiscoveryURL), orEmpty(in.BoundIssuer), orEmpty(in.BoundAudiences), orEmpty(in.CACert)
	if in.TemplateID != nil {
		if template, err = s.deps.OIDCTemplates.ResolveForLink(ctx, actor, managed.OrgID, *in.TemplateID); err != nil {
			return nil, err
		}
		discoveryURL, issuer, audiences, caCert = template.DiscoveryURL, template.BoundIssuer, template.BoundAudiences, template.CACert
		if err := models.AssertOIDCTemplateBinding(in.BoundSubject, in.BoundClaims); err != nil {
			return nil, errutil.BadRequest("%s", err.Error())
		}
	}
	if discoveryURL == "" || issuer == "" {
		return nil, errutil.BadRequest("OIDC discovery URL and issuer are required when not using an auth template.")
	}

	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	encryptedCACert, err := cipher.Encrypt([]byte(caCert))
	if err != nil {
		return nil, err
	}
	settings := models.OIDCSettings{
		DiscoveryURL: discoveryURL, EncryptedCACertificate: encryptedCACert, BoundIssuer: issuer, BoundAudiences: audiences,
		BoundClaims: in.BoundClaims, ClaimMetadataMapping: in.ClaimMetadataMapping, BoundSubject: &in.BoundSubject,
	}
	config := &OIDCConfig{OrgID: managed.OrgID, CACert: caCert}
	if template != nil {
		settings.TemplateID, config.TemplateName = &template.ID, template.Name
	}
	oidcAuth := models.NewOIDCAuth(managed.Identity.ID(), policy, &settings, time.Now())
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodOIDC, changeAdded, func(ctx context.Context, stores Stores) error {
		if template != nil {
			if err := assertTemplateUnchanged(ctx, stores.TemplateLocks, template.ID, template.Name, template.UpdatedAt); err != nil {
				return err
			}
		}
		config.Auth, err = stores.OIDC.Insert(ctx, oidcAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return config, nil
}

func orEmpty(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

// OIDCUpdateInput is a partial update: a nil field keeps its value. UnlinkTemplate is an explicit
// null templateId.
type OIDCUpdateInput struct {
	IdentityID           string
	TemplateID           *uuid.UUID
	UnlinkTemplate       bool
	DiscoveryURL         *string
	CACert               *string
	BoundIssuer          *string
	BoundAudiences       *string
	BoundClaims          map[string]string
	ClaimMetadataMapping map[string]string
	BoundSubject         *string
	Policy               PolicyInput
}

const oidcTemplateManagedMessage = "This identity's OIDC identity provider settings are managed by an auth template. Update the template to change them, or unlink the template by setting templateId to null."

func (s *Service) UpdateOIDC(ctx context.Context, actor *auth.Identity, in *OIDCUpdateInput) (*OIDCConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to update oidc auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	var oidcAuth *models.OIDCAuth
	if managed.has(auth.IdentityAuthMethodOIDC) {
		// The update is compared against the row version, so it starts from the primary's copy.
		if oidcAuth, err = s.deps.Stores.OIDC.FindByIdentityID(ctx, in.IdentityID, pgtx.Primary); err != nil {
			return nil, err
		}
	}
	if oidcAuth == nil {
		return nil, errutil.BadRequest("Failed to update OIDC Auth")
	}
	policy, err := s.changedPolicy(ctx, managed.OrgID, oidcAuth.Policy(), in.Policy)
	if err != nil {
		return nil, err
	}

	changes := models.OIDCChanges{
		DiscoveryURL: in.DiscoveryURL, BoundIssuer: in.BoundIssuer, BoundAudiences: in.BoundAudiences,
		BoundClaims: in.BoundClaims, ClaimMetadataMapping: in.ClaimMetadataMapping, BoundSubject: in.BoundSubject,
		UnlinkTemplate: in.UnlinkTemplate,
	}
	caCert := in.CACert
	var template *OIDCTemplateFields
	current := oidcAuth.TemplateID()
	switch {
	// The UI resends the current template on every save of a linked identity, so only a change
	// of link is resolved (and needs the attach template permission).
	case in.TemplateID != nil && (current == nil || *current != *in.TemplateID):
		if template, err = s.deps.OIDCTemplates.ResolveForLink(ctx, actor, managed.OrgID, *in.TemplateID); err != nil {
			return nil, err
		}
		changes.DiscoveryURL, changes.BoundIssuer, changes.BoundAudiences = &template.DiscoveryURL, &template.BoundIssuer, &template.BoundAudiences
		caCert = &template.CACert
		changes.LinkTemplateID = &template.ID
	case in.TemplateID == nil && !in.UnlinkTemplate && current != nil:
		if in.DiscoveryURL != nil || in.BoundIssuer != nil || in.BoundAudiences != nil || in.CACert != nil {
			return nil, errutil.BadRequest("%s", oidcTemplateManagedMessage)
		}
	}
	if err := oidcAuth.AssertTemplateBindingAfter(&changes); err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}

	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	if caCert != nil {
		if changes.EncryptedCACertificate, err = cipher.Encrypt([]byte(*caCert)); err != nil {
			return nil, err
		}
	}
	oidcAuth.Update(&changes, policy)
	var stored *models.OIDCAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodOIDC, changeUpdated, func(ctx context.Context, stores Stores) error {
		if template != nil {
			if err := assertTemplateUnchanged(ctx, stores.TemplateLocks, template.ID, template.Name, template.UpdatedAt); err != nil {
				return err
			}
		}
		stored, err = stores.OIDC.Update(ctx, oidcAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	config := &OIDCConfig{Auth: stored, OrgID: managed.OrgID}
	if config.CACert, err = decryptOptional(cipher, stored.EncryptedCACertificate()); err != nil {
		return nil, err
	}
	// A resent or untouched link skipped the template load, so its name is read for the audit log.
	if linked := stored.TemplateID(); linked != nil {
		if template != nil {
			config.TemplateName = template.Name
		} else if config.TemplateName, err = s.deps.OIDCTemplates.FindName(ctx, managed.OrgID, *linked); err != nil {
			return nil, err
		}
	}
	return config, nil
}

func (s *Service) GetOIDC(ctx context.Context, actor *auth.Identity, identityID string) (*OIDCConfig, error) {
	managed, err := s.assertCanAccess(ctx, actor, identityID, ActionRead)
	if err != nil {
		return nil, err
	}
	var oidcAuth *models.OIDCAuth
	if managed.has(auth.IdentityAuthMethodOIDC) {
		if oidcAuth, err = s.deps.Stores.OIDC.FindByIdentityID(ctx, identityID, pgtx.Replica); err != nil {
			return nil, err
		}
	}
	if oidcAuth == nil {
		return nil, errutil.BadRequest("The identity does not have OIDC Auth attached")
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	caCert, err := decryptOptional(cipher, oidcAuth.EncryptedCACertificate())
	if err != nil {
		return nil, err
	}
	return &OIDCConfig{Auth: oidcAuth, OrgID: managed.OrgID, CACert: caCert}, nil
}

// RevokeOIDC returns the deleted config without its CA certificate.
func (s *Service) RevokeOIDC(ctx context.Context, actor *auth.Identity, identityID string) (*OIDCConfig, error) {
	managed, err := s.assertCanManageOr(ctx, actor, identityID, ActionRevokeAuth,
		"Failed to revoke oidc auth of identity with more privileged role", "Failed to find identity")
	if err != nil {
		return nil, err
	}
	if !managed.has(auth.IdentityAuthMethodOIDC) {
		return nil, errutil.BadRequest("The identity does not have OIDC auth")
	}
	var deleted *models.OIDCAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodOIDC, changeRemoved, func(ctx context.Context, stores Stores) error {
		if deleted, err = stores.OIDC.DeleteByIdentityID(ctx, identityID); err != nil {
			return err
		}
		if deleted == nil {
			return errutil.BadRequest("The identity does not have OIDC auth")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &OIDCConfig{Auth: deleted, OrgID: managed.OrgID}, nil
}
