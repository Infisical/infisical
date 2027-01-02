package service

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ErrSPIFFEEndpointRefused is a bundle endpoint the egress policy does not let the instance reach.
var ErrSPIFFEEndpointRefused = errors.New("spiffe bundle endpoint resolves to an internal address")

const spiffeEndpointRefusedMessage = "Local IPs not allowed as URL"

// SPIFFEBundles fetches a trust bundle from its HTTPS endpoint, trusting only caCert when one is
// given. An endpoint the egress policy refuses is ErrSPIFFEEndpointRefused.
type SPIFFEBundles interface {
	FetchBundle(ctx context.Context, endpointURL, caCert string) (string, error)
}

// SPIFFEKeyMisses limits how often logins refetch a cached bundle that lacks their signing key.
type SPIFFEKeyMisses interface {
	// ClaimRefresh is true for one login per config in each cooldown, and false when the claim
	// cannot be recorded, so a login never refetches without one.
	ClaimRefresh(ctx context.Context, configID uuid.UUID) bool
}

type SPIFFELoginInput struct {
	IdentityID       string
	JWT              string
	OrganizationSlug *string
	Client           LoginClient
}

type SPIFFELogin struct {
	IssuedLogin
	Auth *models.SPIFFEAuth
}

func (s *Service) LoginSPIFFE(ctx context.Context, in SPIFFELoginInput) (*SPIFFELogin, error) {
	spiffeAuth, err := s.deps.Stores.SPIFFE.FindByIdentityID(ctx, in.IdentityID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if spiffeAuth == nil {
		return nil, errutil.NotFound("SPIFFE auth method not found for identity, did you configure SPIFFE auth?")
	}
	issued, err := s.deps.Login.Login(ctx, &LoginInput{
		IdentityID: in.IdentityID, AuthMethod: auth.IdentityAuthMethodSPIFFE, OrganizationSlug: in.OrganizationSlug,
		Policy: spiffeAuth.Policy(), Client: in.Client,
		Verify: func(ctx context.Context, identity *mi.Identity) (*VerifiedLogin, error) {
			audiences := spiffeAuth.AllowedAudiences()
			bundle, fromCache, err := s.resolveSPIFFEBundle(ctx, spiffeAuth, identity.OrgID(), false)
			if err != nil {
				return nil, err
			}
			claims, failure := bundle.VerifySVID(in.JWT, audiences, time.Now())
			// The signing key may have rotated since the bundle was cached: one login per cooldown
			// refetches it and tries again.
			if failure == models.SVIDNoMatchingKey && fromCache && s.deps.SPIFFEKeyMisses.ClaimRefresh(ctx, spiffeAuth.ID()) {
				if bundle, _, err = s.resolveSPIFFEBundle(ctx, spiffeAuth, identity.OrgID(), true); err != nil {
					return nil, err
				}
				claims, failure = bundle.VerifySVID(in.JWT, audiences, time.Now())
			}
			if failure != "" {
				return nil, identity.LoginRefusal(failure, "jwt_svid_verification_failed")
			}
			if !spiffeAuth.AllowsSVID(claims) {
				return nil, identity.LoginRefusal("Access denied", "spiffe_claims_invalid")
			}
			return &VerifiedLogin{}, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &SPIFFELogin{IssuedLogin: *issued, Auth: spiffeAuth}, nil
}

// SPIFFETrustBundle is where a config's trust bundle comes from, in plaintext: a static bundle,
// or an HTTPS endpoint serving one.
type SPIFFETrustBundle struct {
	Profile string
	// Bundle is the static profile's JWKS.
	Bundle string
	// The remote profile's endpoint, the CA certificate it presents (optional) and how long a
	// fetched bundle is used.
	EndpointURL        string
	CACert             string
	RefreshHintSeconds int
	// CachedBundleLastRefreshedAt is only answered, never set by a request.
	CachedBundleLastRefreshedAt *time.Time
}

// SPIFFEConfig is a config with its trust bundle decrypted and the organization the change was
// made through.
type SPIFFEConfig struct {
	Auth        *models.SPIFFEAuth
	OrgID       string
	TrustBundle SPIFFETrustBundle
}

type SPIFFEAttachInput struct {
	IdentityID       string
	TrustDomain      string
	AllowedSPIFFEIDs string
	AllowedAudiences string
	TrustBundle      SPIFFETrustBundle
	Policy           PolicyInput
}

func (s *Service) AttachSPIFFE(ctx context.Context, actor *auth.Identity, in *SPIFFEAttachInput) (*SPIFFEConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to add SPIFFE auth to identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if managed.has(auth.IdentityAuthMethodSPIFFE) {
		return nil, errutil.BadRequest("Failed to add SPIFFE Auth to already configured identity")
	}
	policy, err := s.newPolicy(ctx, managed.OrgID, in.Policy)
	if err != nil {
		return nil, err
	}
	if err := s.validateSPIFFETrustBundle(ctx, &in.TrustBundle); err != nil {
		return nil, err
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	change, err := encryptSPIFFETrustBundle(cipher, &in.TrustBundle)
	if err != nil {
		return nil, err
	}
	hint := in.TrustBundle.RefreshHintSeconds
	if hint == 0 {
		hint = models.DefaultSPIFFEBundleRefreshHintSeconds
	}
	spiffeAuth := models.NewSPIFFEAuth(managed.Identity.ID(), policy, &models.SPIFFESettings{
		TrustDomain: in.TrustDomain, AllowedSPIFFEIDs: in.AllowedSPIFFEIDs, AllowedAudiences: in.AllowedAudiences,
		ConfigurationType: change.ConfigurationType, EncryptedCABundleJWKS: change.EncryptedCABundleJWKS,
		BundleEndpointURL: change.BundleEndpointURL, EncryptedBundleEndpointCACert: change.EncryptedBundleEndpointCACert,
		BundleRefreshHintSeconds: hint,
	}, time.Now())
	var stored *models.SPIFFEAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodSPIFFE, changeAdded, func(ctx context.Context, stores Stores) error {
		stored, err = stores.SPIFFE.Insert(ctx, spiffeAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.spiffeConfig(stored, managed.OrgID, cipher)
}

// SPIFFEUpdateInput is a partial update: a nil field keeps its value. A trust bundle replaces the
// stored one as a whole.
type SPIFFEUpdateInput struct {
	IdentityID       string
	TrustDomain      *string
	AllowedSPIFFEIDs *string
	AllowedAudiences *string
	TrustBundle      *SPIFFETrustBundle
	Policy           PolicyInput
}

func (s *Service) UpdateSPIFFE(ctx context.Context, actor *auth.Identity, in *SPIFFEUpdateInput) (*SPIFFEConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to update SPIFFE auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	var spiffeAuth *models.SPIFFEAuth
	if managed.has(auth.IdentityAuthMethodSPIFFE) {
		// The update is compared against the row version, so it starts from the primary's copy.
		if spiffeAuth, err = s.deps.Stores.SPIFFE.FindByIdentityID(ctx, in.IdentityID, pgtx.Primary); err != nil {
			return nil, err
		}
	}
	if spiffeAuth == nil {
		return nil, errutil.BadRequest("Failed to update SPIFFE Auth")
	}
	policy, err := s.changedPolicy(ctx, managed.OrgID, spiffeAuth.Policy(), in.Policy)
	if err != nil {
		return nil, err
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	changes := models.SPIFFEChanges{TrustDomain: in.TrustDomain, AllowedSPIFFEIDs: in.AllowedSPIFFEIDs, AllowedAudiences: in.AllowedAudiences}
	if in.TrustBundle != nil {
		if err := s.validateSPIFFETrustBundle(ctx, &*in.TrustBundle); err != nil {
			return nil, err
		}
		if changes.TrustBundle, err = encryptSPIFFETrustBundle(cipher, &*in.TrustBundle); err != nil {
			return nil, err
		}
	}
	spiffeAuth.Update(changes, policy)

	var stored *models.SPIFFEAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodSPIFFE, changeUpdated, func(ctx context.Context, stores Stores) error {
		stored, err = stores.SPIFFE.Update(ctx, spiffeAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.spiffeConfig(stored, managed.OrgID, cipher)
}

func (s *Service) GetSPIFFE(ctx context.Context, actor *auth.Identity, identityID string) (*SPIFFEConfig, error) {
	managed, err := s.assertCanAccess(ctx, actor, identityID, ActionRead)
	if err != nil {
		return nil, err
	}
	spiffeAuth, err := s.attachedSPIFFE(ctx, managed, identityID)
	if err != nil {
		return nil, err
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	return s.spiffeConfig(spiffeAuth, managed.OrgID, cipher)
}

func (s *Service) RevokeSPIFFE(ctx context.Context, actor *auth.Identity, identityID string) (*SPIFFEConfig, error) {
	managed, err := s.assertCanManageOr(ctx, actor, identityID, ActionRevokeAuth,
		"Failed to revoke SPIFFE auth of identity with more privileged role", "Failed to find identity")
	if err != nil {
		return nil, err
	}
	if !managed.has(auth.IdentityAuthMethodSPIFFE) {
		return nil, errutil.BadRequest("The identity does not have SPIFFE auth")
	}
	var deleted *models.SPIFFEAuth
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodSPIFFE, changeRemoved, func(ctx context.Context, stores Stores) error {
		if deleted, err = stores.SPIFFE.DeleteByIdentityID(ctx, identityID); err != nil {
			return err
		}
		if deleted == nil {
			return errutil.BadRequest("The identity does not have SPIFFE auth")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	return s.spiffeConfig(deleted, managed.OrgID, cipher)
}

// RefreshSPIFFEBundle refetches a remote bundle now. It needs the identity's edit permission, not
// the one for its auth methods.
func (s *Service) RefreshSPIFFEBundle(ctx context.Context, actor *auth.Identity, identityID string) (*SPIFFEConfig, error) {
	managed, err := s.assertCanAccess(ctx, actor, identityID, ActionEdit)
	if err != nil {
		return nil, err
	}
	spiffeAuth, err := s.attachedSPIFFE(ctx, managed, identityID)
	if err != nil {
		return nil, err
	}
	if spiffeAuth.IsStatic() {
		return nil, errutil.BadRequest("Bundle refresh is only applicable to identities with remote SPIFFE Auth configuration")
	}
	if _, _, err := s.resolveSPIFFEBundle(ctx, spiffeAuth, managed.OrgID, true); err != nil {
		return nil, err
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	config, err := s.spiffeConfig(spiffeAuth, managed.OrgID, cipher)
	if err != nil {
		return nil, err
	}
	// The config as read, with the refresh that was just stored.
	refreshedAt := time.Now()
	config.TrustBundle.CachedBundleLastRefreshedAt = &refreshedAt
	return config, nil
}

func (s *Service) attachedSPIFFE(ctx context.Context, managed *ManagedIdentity, identityID string) (*models.SPIFFEAuth, error) {
	if managed.has(auth.IdentityAuthMethodSPIFFE) {
		spiffeAuth, err := s.deps.Stores.SPIFFE.FindByIdentityID(ctx, identityID, pgtx.Replica)
		if err != nil || spiffeAuth != nil {
			return spiffeAuth, err
		}
	}
	return nil, errutil.BadRequest("The identity does not have SPIFFE Auth attached")
}

// spiffeConfig decrypts what the API answers of a config's trust bundle.
func (s *Service) spiffeConfig(spiffeAuth *models.SPIFFEAuth, orgID uuid.UUID, cipher Cipher) (*SPIFFEConfig, error) {
	rec := spiffeAuth.Record()
	decrypt := func(encrypted []byte) (string, error) {
		if len(encrypted) == 0 {
			return "", nil
		}
		plain, err := cipher.Decrypt(encrypted)
		return string(plain), err
	}
	bundle := SPIFFETrustBundle{Profile: rec.ConfigurationType}
	var err error
	if spiffeAuth.IsStatic() {
		bundle.Bundle, err = decrypt(rec.EncryptedCABundleJWKS)
	} else {
		bundle.Profile = models.SPIFFEProfileHTTPSWebBundle
		if rec.BundleEndpointURL != nil {
			bundle.EndpointURL = *rec.BundleEndpointURL
		}
		bundle.RefreshHintSeconds, bundle.CachedBundleLastRefreshedAt = rec.BundleRefreshHintSeconds, rec.CachedBundleLastRefreshedAt
		bundle.CACert, err = decrypt(rec.EncryptedBundleEndpointCACert)
	}
	if err != nil {
		return nil, err
	}
	return &SPIFFEConfig{Auth: spiffeAuth, OrgID: orgID.String(), TrustBundle: bundle}, nil
}

// encryptSPIFFETrustBundle turns a trust bundle into its columns. A static bundle keeps the
// stored refresh hint.
func encryptSPIFFETrustBundle(cipher Cipher, bundle *SPIFFETrustBundle) (*models.SPIFFETrustBundleChange, error) {
	change := &models.SPIFFETrustBundleChange{ConfigurationType: bundle.Profile}
	var err error
	if bundle.Profile == models.SPIFFEProfileStatic {
		change.EncryptedCABundleJWKS, err = cipher.Encrypt([]byte(bundle.Bundle))
		return change, err
	}
	change.BundleEndpointURL, change.BundleRefreshHintSeconds = &bundle.EndpointURL, &bundle.RefreshHintSeconds
	if bundle.CACert != "" {
		change.EncryptedBundleEndpointCACert, err = cipher.Encrypt([]byte(bundle.CACert))
	}
	return change, err
}

// validateSPIFFETrustBundle refuses a static bundle that does not parse, and a remote one that
// cannot be fetched and parsed right now.
func (s *Service) validateSPIFFETrustBundle(ctx context.Context, bundle *SPIFFETrustBundle) error {
	if bundle.Profile == models.SPIFFEProfileStatic {
		_, err := models.ParseSPIFFEBundle(bundle.Bundle)
		return err
	}
	fetched, err := s.deps.SPIFFEBundles.FetchBundle(ctx, bundle.EndpointURL, bundle.CACert)
	if errors.Is(err, ErrSPIFFEEndpointRefused) {
		return errutil.BadRequest(spiffeEndpointRefusedMessage)
	}
	if err != nil {
		return errutil.BadRequest("Failed to fetch or validate the remote SPIFFE trust bundle. Verify the bundle endpoint URL and CA certificate are correct.").WithErr(err)
	}
	_, err = models.ParseSPIFFEBundle(fetched)
	return err
}

// resolveSPIFFEBundle is the bundle a login verifies against: the static one, or the remote one
// from the config's cache while it is fresh, else fetched and cached.
func (s *Service) resolveSPIFFEBundle(ctx context.Context, spiffeAuth *models.SPIFFEAuth, orgID uuid.UUID, forceRefresh bool) (bundle *models.SPIFFEBundle, fromCache bool, err error) {
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, false, err
	}
	rec := spiffeAuth.Record()
	if spiffeAuth.IsStatic() {
		if len(rec.EncryptedCABundleJWKS) == 0 {
			return nil, false, errutil.BadRequest("Static SPIFFE auth has no CA bundle JWKS configured")
		}
		plain, err := cipher.Decrypt(rec.EncryptedCABundleJWKS)
		if err != nil {
			return nil, false, err
		}
		bundle, err = models.ParseSPIFFEBundle(string(plain))
		return bundle, false, err
	}

	if !forceRefresh && spiffeAuth.IsCachedBundleFresh(time.Now()) {
		plain, err := cipher.Decrypt(rec.EncryptedCachedBundleJWKS)
		if err != nil {
			return nil, false, err
		}
		bundle, err = models.ParseSPIFFEBundle(string(plain))
		return bundle, true, err
	}

	if rec.BundleEndpointURL == nil || *rec.BundleEndpointURL == "" {
		return nil, false, errutil.BadRequest("Remote SPIFFE auth has no bundle endpoint URL configured")
	}
	caCert := ""
	if len(rec.EncryptedBundleEndpointCACert) > 0 {
		plain, err := cipher.Decrypt(rec.EncryptedBundleEndpointCACert)
		if err != nil {
			return nil, false, err
		}
		caCert = string(plain)
	}
	fetched, err := s.deps.SPIFFEBundles.FetchBundle(ctx, *rec.BundleEndpointURL, caCert)
	if errors.Is(err, ErrSPIFFEEndpointRefused) {
		return nil, false, errutil.BadRequest(spiffeEndpointRefusedMessage)
	}
	if err != nil {
		return nil, false, errutil.BadRequest("Failed to fetch SPIFFE trust bundle from remote endpoint: %s", err.Error())
	}
	if bundle, err = models.ParseSPIFFEBundle(fetched); err != nil {
		return nil, false, err
	}
	encrypted, err := cipher.Encrypt([]byte(fetched))
	if err != nil {
		return nil, false, err
	}
	if err := s.deps.Stores.SPIFFE.UpdateCachedBundle(ctx, spiffeAuth.ID(), encrypted, time.Now()); err != nil {
		return nil, false, err
	}
	return bundle, false, nil
}
