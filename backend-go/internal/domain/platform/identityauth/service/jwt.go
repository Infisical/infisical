package service

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Cipher encrypts and decrypts under one organization's data key.
type Cipher interface {
	Encrypt(plainText []byte) ([]byte, error)
	Decrypt(cipherText []byte) ([]byte, error)
}

// OrgCipher opens the cipher of an organization's data key, which holds the secrets of its
// identities' auth configs.
type OrgCipher interface {
	OrganizationCipher(ctx context.Context, orgID uuid.UUID) (Cipher, error)
}

// JWTRefusal is a token the signature check refused, with the reason code of the failed-login
// audit log.
type JWTRefusal struct { //nolint:errname // a refusal is named for what it is
	ReasonCode string
	Message    string
}

func (r *JWTRefusal) Error() string { return r.Message }

// JWTSignatureVerifier checks a token's signature and validity window and returns its claims. A
// token it refuses is a *JWTRefusal.
type JWTSignatureVerifier interface {
	// VerifyWithJWKS uses the key the token names out of the JWKS endpoint, reached trusting only
	// caCert when one is set.
	VerifyWithJWKS(ctx context.Context, identityID, jwksURL, caCert, token string) (map[string]any, error)
	// VerifyWithKeys tries every PEM key.
	VerifyWithKeys(publicKeys []string, token string) (map[string]any, error)
}

type JWTLoginInput struct {
	IdentityID       string
	JWT              string
	OrganizationSlug *string
	Client           LoginClient
}

type JWTLogin struct {
	IssuedLogin
	Auth *models.JWTAuth
}

func (s *Service) LoginJWT(ctx context.Context, in JWTLoginInput) (*JWTLogin, error) {
	jwtAuth, err := s.deps.Stores.JWT.FindByIdentityID(ctx, in.IdentityID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if jwtAuth == nil {
		return nil, errutil.NotFound("JWT auth method not found for identity, did you configure JWT auth?")
	}
	issued, err := s.deps.Login.Login(ctx, &LoginInput{
		IdentityID: in.IdentityID, AuthMethod: auth.IdentityAuthMethodJWT, OrganizationSlug: in.OrganizationSlug,
		Policy: jwtAuth.Policy(), Client: in.Client,
		Verify: func(ctx context.Context, identity *mi.Identity) (*VerifiedLogin, error) {
			claims, err := s.verifyJWTSignature(ctx, jwtAuth, in.JWT, identity)
			if err != nil {
				var refused *JWTRefusal
				if errors.As(err, &refused) {
					return nil, identity.LoginRefusal(refused.Message, refused.ReasonCode)
				}
				return nil, err
			}
			if refusal := jwtAuth.ClaimsRefusal(claims); refusal != nil {
				if refusal.Forbidden {
					return nil, errutil.Forbidden("%s", refusal.Message).WithName("PermissionDenied")
				}
				return nil, identity.LoginRefusal(refusal.Message, refusal.ReasonCode)
			}
			return &VerifiedLogin{}, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &JWTLogin{IssuedLogin: *issued, Auth: jwtAuth}, nil
}

func (s *Service) verifyJWTSignature(ctx context.Context, jwtAuth *models.JWTAuth, token string, identity *mi.Identity) (map[string]any, error) {
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, identity.OrgID())
	if err != nil {
		return nil, err
	}
	if jwtAuth.IsJWKS() {
		caCert, err := cipher.Decrypt(jwtAuth.EncryptedJWKSCACert())
		if err != nil {
			return nil, err
		}
		return s.deps.JWTKeys.VerifyWithJWKS(ctx, identity.ID().String(), jwtAuth.JWKSURL(), string(caCert), token)
	}
	publicKeys, err := cipher.Decrypt(jwtAuth.EncryptedPublicKeys())
	if err != nil {
		return nil, err
	}
	return s.deps.JWTKeys.VerifyWithKeys(strings.Split(string(publicKeys), ","), token)
}

// JWTConfig is a config with its secrets in the clear and the organization it was reached through.
type JWTConfig struct {
	Auth       *models.JWTAuth
	OrgID      string
	JWKSCACert string
	PublicKeys []string
}

// JWTSettingsInput are the settings of a JWT Auth config as an admin writes them.
type JWTSettingsInput struct {
	ConfigurationType string
	JWKSURL           string
	JWKSCACert        string
	PublicKeys        []string
	BoundIssuer       string
	BoundAudiences    string
	BoundClaims       map[string]string
	BoundSubject      string
}

type JWTAttachInput struct {
	IdentityID string
	Settings   JWTSettingsInput
	Policy     PolicyInput
}

func (s *Service) AttachJWT(ctx context.Context, actor *auth.Identity, in *JWTAttachInput) (*JWTConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to add jwt auth to identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if managed.has(auth.IdentityAuthMethodJWT) {
		return nil, errutil.BadRequest("Failed to add JWT Auth to already configured identity")
	}
	policy, err := s.newPolicy(ctx, managed.OrgID, in.Policy)
	if err != nil {
		return nil, err
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	encryptedCACert, err := cipher.Encrypt([]byte(in.Settings.JWKSCACert))
	if err != nil {
		return nil, err
	}
	encryptedPublicKeys, err := cipher.Encrypt([]byte(strings.Join(in.Settings.PublicKeys, ",")))
	if err != nil {
		return nil, err
	}
	jwtAuth := models.NewJWTAuth(managed.Identity.ID(), policy, &models.JWTSettings{
		ConfigurationType: in.Settings.ConfigurationType, JWKSURL: in.Settings.JWKSURL,
		EncryptedJWKSCACert: encryptedCACert, EncryptedPublicKeys: encryptedPublicKeys,
		BoundIssuer: in.Settings.BoundIssuer, BoundAudiences: in.Settings.BoundAudiences,
		BoundClaims: in.Settings.BoundClaims, BoundSubject: in.Settings.BoundSubject,
	}, time.Now())
	var stored *models.JWTAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodJWT, changeAdded, func(ctx context.Context, stores Stores) error {
		stored, err = stores.JWT.Insert(ctx, jwtAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return &JWTConfig{Auth: stored, OrgID: managed.OrgID.String(), JWKSCACert: in.Settings.JWKSCACert, PublicKeys: in.Settings.PublicKeys}, nil
}

// JWTUpdateInput is a partial update: a nil field keeps its value.
type JWTUpdateInput struct {
	IdentityID        string
	ConfigurationType *string
	JWKSURL           *string
	JWKSCACert        *string
	PublicKeys        []string
	BoundIssuer       *string
	BoundAudiences    *string
	BoundClaims       map[string]string
	BoundSubject      *string
	Policy            PolicyInput
}

func (s *Service) UpdateJWT(ctx context.Context, actor *auth.Identity, in *JWTUpdateInput) (*JWTConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to update jwt auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	var jwtAuth *models.JWTAuth
	if managed.has(auth.IdentityAuthMethodJWT) {
		// The update is compared against the row version, so it starts from the primary's copy.
		if jwtAuth, err = s.deps.Stores.JWT.FindByIdentityID(ctx, in.IdentityID, pgtx.Primary); err != nil {
			return nil, err
		}
	}
	if jwtAuth == nil {
		return nil, errutil.BadRequest("Failed to update JWT Auth")
	}
	policy, err := s.changedPolicy(ctx, managed.OrgID, jwtAuth.Policy(), in.Policy)
	if err != nil {
		return nil, err
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	changes := models.JWTChanges{
		ConfigurationType: in.ConfigurationType, JWKSURL: in.JWKSURL, BoundIssuer: in.BoundIssuer,
		BoundAudiences: in.BoundAudiences, BoundClaims: in.BoundClaims, BoundSubject: in.BoundSubject,
	}
	if in.JWKSCACert != nil {
		if changes.EncryptedJWKSCACert, err = cipher.Encrypt([]byte(*in.JWKSCACert)); err != nil {
			return nil, err
		}
	}
	if in.PublicKeys != nil {
		if changes.EncryptedPublicKeys, err = cipher.Encrypt([]byte(strings.Join(in.PublicKeys, ","))); err != nil {
			return nil, err
		}
	}
	jwtAuth.Update(&changes, policy)
	var stored *models.JWTAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodJWT, changeUpdated, func(ctx context.Context, stores Stores) error {
		stored, err = stores.JWT.Update(ctx, jwtAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return decryptedJWTConfig(stored, managed.OrgID, cipher)
}

func decryptedJWTConfig(jwtAuth *models.JWTAuth, orgID uuid.UUID, cipher Cipher) (*JWTConfig, error) {
	caCert, err := cipher.Decrypt(jwtAuth.EncryptedJWKSCACert())
	if err != nil {
		return nil, err
	}
	publicKeys, err := cipher.Decrypt(jwtAuth.EncryptedPublicKeys())
	if err != nil {
		return nil, err
	}
	return &JWTConfig{Auth: jwtAuth, OrgID: orgID.String(), JWKSCACert: string(caCert), PublicKeys: strings.Split(string(publicKeys), ",")}, nil
}

func (s *Service) GetJWT(ctx context.Context, actor *auth.Identity, identityID string) (*JWTConfig, error) {
	managed, err := s.assertCanAccess(ctx, actor, identityID, ActionRead)
	if err != nil {
		return nil, err
	}
	var jwtAuth *models.JWTAuth
	if managed.has(auth.IdentityAuthMethodJWT) {
		if jwtAuth, err = s.deps.Stores.JWT.FindByIdentityID(ctx, identityID, pgtx.Replica); err != nil {
			return nil, err
		}
	}
	if jwtAuth == nil {
		return nil, errutil.BadRequest("The identity does not have JWT Auth attached")
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	return decryptedJWTConfig(jwtAuth, managed.OrgID, cipher)
}

// RevokeJWT returns the deleted config without its secrets.
func (s *Service) RevokeJWT(ctx context.Context, actor *auth.Identity, identityID string) (*JWTConfig, error) {
	managed, err := s.assertCanManageOr(ctx, actor, identityID, ActionRevokeAuth,
		"Failed to revoke jwt auth of identity with more privileged role", "Failed to find identity")
	if err != nil {
		return nil, err
	}
	if !managed.has(auth.IdentityAuthMethodJWT) {
		return nil, errutil.BadRequest("The identity does not have JWT auth")
	}
	var deleted *models.JWTAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodJWT, changeRemoved, func(ctx context.Context, stores Stores) error {
		if deleted, err = stores.JWT.DeleteByIdentityID(ctx, identityID); err != nil {
			return err
		}
		if deleted == nil {
			return errutil.BadRequest("The identity does not have JWT auth")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &JWTConfig{Auth: deleted, OrgID: managed.OrgID.String()}, nil
}
