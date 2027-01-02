package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type TLSCertLoginInput struct {
	IdentityID string
	// ClientCertificate is the certificate header the TLS-terminating proxy forwarded.
	ClientCertificate string
	OrganizationSlug  *string
	Client            LoginClient
}

type TLSCertLogin struct {
	IssuedLogin
	Auth *models.TLSCertAuth
}

func (s *Service) LoginTLSCert(ctx context.Context, in TLSCertLoginInput) (*TLSCertLogin, error) {
	// A config just attached must be usable on the next request, before replicas catch up.
	tlsCertAuth, err := s.deps.Stores.TLSCert.FindByIdentityID(ctx, in.IdentityID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if tlsCertAuth == nil {
		return nil, errutil.NotFound("TLS Certificate auth method not found for identity, did you configure TLS Certificate auth?")
	}
	issued, err := s.deps.Login.Login(ctx, &LoginInput{
		IdentityID: in.IdentityID, AuthMethod: auth.IdentityAuthMethodTLSCert, OrganizationSlug: in.OrganizationSlug,
		Policy: tlsCertAuth.Policy(), Client: in.Client,
		Verify: func(ctx context.Context, identity *mi.Identity) (*VerifiedLogin, error) {
			caCertificate, err := s.decryptTLSCertCA(ctx, identity.OrgID(), tlsCertAuth)
			if err != nil {
				return nil, err
			}
			certificate, refusal, err := tlsCertAuth.VerifyClientCertificate(caCertificate, in.ClientCertificate, time.Now())
			if err != nil {
				return nil, err
			}
			if refusal != nil {
				return nil, identity.LoginRefusal(refusal.Message, refusal.ReasonCode)
			}
			return &VerifiedLogin{Confirmation: tlsCertAuth.ConfirmationFor(certificate)}, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &TLSCertLogin{IssuedLogin: *issued, Auth: tlsCertAuth}, nil
}

// TLSCertConfig is a config with the organization the change was made through. CACertificate is
// set only when the config is read.
type TLSCertConfig struct {
	Auth          *models.TLSCertAuth
	OrgID         string
	CACertificate string
}

type TLSCertAttachInput struct {
	IdentityID             string
	CACertificate          string
	AllowedCommonNames     *string
	AllowedSubjectAltNames []string
	VerifyChain            bool
	BindTokenToCertificate bool
	Policy                 PolicyInput
}

func (s *Service) AttachTLSCert(ctx context.Context, actor *auth.Identity, in *TLSCertAttachInput) (*TLSCertConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to add TLS Certificate auth to identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if managed.has(auth.IdentityAuthMethodTLSCert) {
		return nil, errutil.BadRequest("Failed to add TLS Certificate Auth to already configured identity")
	}
	policy, err := s.newPolicy(ctx, managed.OrgID, in.Policy)
	if err != nil {
		return nil, err
	}
	if err := models.AssertCACertificateUsable(in.CACertificate, time.Now()); err != nil {
		return nil, err
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	encryptedCA, err := cipher.Encrypt([]byte(in.CACertificate))
	if err != nil {
		return nil, err
	}
	tlsCertAuth := models.NewTLSCertAuth(managed.Identity.ID(), policy, models.TLSCertSettings{
		EncryptedCACertificate: encryptedCA, AllowedCommonNames: in.AllowedCommonNames,
		AllowedSubjectAltNames: in.AllowedSubjectAltNames,
		VerifyChain:            in.VerifyChain, BindTokenToCertificate: in.BindTokenToCertificate,
	}, time.Now())
	var stored *models.TLSCertAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodTLSCert, changeAdded, func(ctx context.Context, stores Stores) error {
		stored, err = stores.TLSCert.Insert(ctx, tlsCertAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &TLSCertConfig{Auth: stored, OrgID: managed.OrgID.String()}, nil
}

// TLSCertUpdateInput is a partial update: a zero field keeps its value, and the allow lists are
// cleared with their Clear flag.
type TLSCertUpdateInput struct {
	IdentityID                  string
	CACertificate               string
	AllowedCommonNames          *string
	ClearAllowedCommonNames     bool
	AllowedSubjectAltNames      []string
	ClearAllowedSubjectAltNames bool
	VerifyChain                 *bool
	BindTokenToCertificate      *bool
	Policy                      PolicyInput
}

func (s *Service) UpdateTLSCert(ctx context.Context, actor *auth.Identity, in *TLSCertUpdateInput) (*TLSCertConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to update TLS Certificate auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	var tlsCertAuth *models.TLSCertAuth
	if managed.has(auth.IdentityAuthMethodTLSCert) {
		// The update is compared against the row version, so it starts from the primary's copy.
		if tlsCertAuth, err = s.deps.Stores.TLSCert.FindByIdentityID(ctx, in.IdentityID, pgtx.Primary); err != nil {
			return nil, err
		}
	}
	if tlsCertAuth == nil {
		return nil, errutil.NotFound("The identity does not have TLS Certificate Auth attached")
	}
	policy, err := s.changedPolicy(ctx, managed.OrgID, tlsCertAuth.Policy(), in.Policy)
	if err != nil {
		return nil, err
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	changes := models.TLSCertChanges{
		AllowedCommonNames: in.AllowedCommonNames, ClearAllowedCommonNames: in.ClearAllowedCommonNames,
		AllowedSubjectAltNames: in.AllowedSubjectAltNames, ClearAllowedSubjectAltNames: in.ClearAllowedSubjectAltNames,
		VerifyChain: in.VerifyChain, BindTokenToCertificate: in.BindTokenToCertificate,
	}
	if in.CACertificate != "" {
		stored, err := cipher.Decrypt(tlsCertAuth.EncryptedCACertificate())
		if err != nil {
			return nil, err
		}
		// Resending the stored CA with another change is not refused for a CA that has since
		// expired.
		if !models.IsSameCACertificate(in.CACertificate, string(stored)) {
			if err := models.AssertCACertificateUsable(in.CACertificate, time.Now()); err != nil {
				return nil, err
			}
		}
		if changes.EncryptedCACertificate, err = cipher.Encrypt([]byte(in.CACertificate)); err != nil {
			return nil, err
		}
	}
	turnsBindingOn := tlsCertAuth.Update(&changes, policy)

	identityID := managed.Identity.ID()
	var stored *models.TLSCertAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodTLSCert, changeUpdated, func(ctx context.Context, stores Stores) error {
		if stored, err = stores.TLSCert.Update(ctx, tlsCertAuth); err != nil {
			return err
		}
		if turnsBindingOn {
			return stores.Tokens.InsertAuthMethodRevocation(ctx, identityID, auth.IdentityAuthMethodTLSCert)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if turnsBindingOn {
		if err := s.deps.TokenCaches.BumpRevocationVersion(ctx, identityID); err != nil {
			return nil, err
		}
	}
	return &TLSCertConfig{Auth: stored, OrgID: managed.OrgID.String()}, nil
}

func (s *Service) GetTLSCert(ctx context.Context, actor *auth.Identity, identityID string) (*TLSCertConfig, error) {
	managed, err := s.assertCanAccess(ctx, actor, identityID, ActionRead)
	if err != nil {
		return nil, err
	}
	var tlsCertAuth *models.TLSCertAuth
	if managed.has(auth.IdentityAuthMethodTLSCert) {
		if tlsCertAuth, err = s.deps.Stores.TLSCert.FindByIdentityID(ctx, identityID, pgtx.Replica); err != nil {
			return nil, err
		}
	}
	if tlsCertAuth == nil {
		return nil, errutil.BadRequest("The identity does not have TLS Certificate Auth attached")
	}
	caCertificate, err := s.decryptTLSCertCA(ctx, managed.OrgID, tlsCertAuth)
	if err != nil {
		return nil, err
	}
	return &TLSCertConfig{Auth: tlsCertAuth, OrgID: managed.OrgID.String(), CACertificate: caCertificate}, nil
}

func (s *Service) RevokeTLSCert(ctx context.Context, actor *auth.Identity, identityID string) (*TLSCertConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, identityID, ActionRevokeAuth, "Failed to revoke TLS Certificate auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if !managed.has(auth.IdentityAuthMethodTLSCert) {
		return nil, errutil.BadRequest("The identity does not have TLS Certificate auth")
	}
	var deleted *models.TLSCertAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodTLSCert, changeRemoved, func(ctx context.Context, stores Stores) error {
		if deleted, err = stores.TLSCert.DeleteByIdentityID(ctx, identityID); err != nil {
			return err
		}
		if deleted == nil {
			return errutil.BadRequest("The identity does not have TLS Certificate auth")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &TLSCertConfig{Auth: deleted, OrgID: managed.OrgID.String()}, nil
}

func (s *Service) decryptTLSCertCA(ctx context.Context, orgID uuid.UUID, tlsCertAuth *models.TLSCertAuth) (string, error) {
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, orgID)
	if err != nil {
		return "", err
	}
	caCertificate, err := cipher.Decrypt(tlsCertAuth.EncryptedCACertificate())
	if err != nil {
		return "", err
	}
	return string(caCertificate), nil
}
