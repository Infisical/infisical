// Package service issues each organization's Agent Proxy certificates: a lazily created root CA and the
// week-long intermediate CAs it signs for proxies. Spec: ee/services/agent-proxy-ca/agent-proxy-ca-service.ts.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/agentproxyca/models"
	"github.com/infisical/api/internal/domain/agentvault/agentproxyca/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Cipher encrypts with an organization's KMS data key.
type Cipher interface {
	Encrypt(plainText []byte) ([]byte, error)
	Decrypt(cipherText []byte) ([]byte, error)
}

type OrgCiphers interface {
	OrganizationCipher(ctx context.Context, orgID string) (Cipher, error)
}

type License interface {
	HasFeature(ctx context.Context, orgID string, feature licensemodels.PlanFeature) bool
}

// OrgMembership fails unless the actor belongs to the organization.
type OrgMembership interface {
	AssertMember(ctx context.Context, actor *auth.Identity) error
}

type Stores struct {
	Configs store.Store
}

type Deps struct {
	Tx         pgtx.Runner[Stores]
	Configs    store.Store
	OrgCiphers OrgCiphers
	License    License
	Membership OrgMembership
	Now        func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

// RootCA is the org's root certificate as the API shows it.
type RootCA struct {
	Certificate  string
	KeyAlgorithm string
	IssuedAt     time.Time
	Expiration   time.Time
	SerialNumber string
}

// GetRootCA returns the org's root CA certificate, creating the CA on first use.
func (s *Service) GetRootCA(ctx context.Context, actor *auth.Identity) (*RootCA, error) {
	orgID, err := s.authorize(ctx, actor)
	if err != nil {
		return nil, err
	}
	config, ca, err := s.rootCA(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return &RootCA{
		Certificate: models.ToPEM(ca.Certificate.Raw), KeyAlgorithm: config.RootCaKeyAlgorithm,
		IssuedAt: config.RootCaIssuedAt, Expiration: config.RootCaExpiration, SerialNumber: config.RootCaSerialNumber,
	}, nil
}

// SignIntermediate signs an intermediate CA for the proxy's ECDSA P-256 public key.
func (s *Service) SignIntermediate(ctx context.Context, actor *auth.Identity, publicKeyPEM string) (*models.Intermediate, error) {
	orgID, err := s.authorize(ctx, actor)
	if err != nil {
		return nil, err
	}
	_, ca, err := s.rootCA(ctx, orgID)
	if err != nil {
		return nil, err
	}
	now := s.deps.Now()
	if !now.Before(ca.Certificate.NotAfter) {
		return nil, errutil.BadRequest("The organization's agent proxy root CA has expired and can no longer sign intermediate certificates.")
	}
	publicKey, ok := models.ParseIntermediatePublicKey(publicKeyPEM)
	if !ok {
		return nil, errutil.BadRequest("Invalid public key: must be an ECDSA P-256 public key in PEM format")
	}
	intermediate, err := ca.SignIntermediate(orgID, publicKey, now)
	if err != nil {
		return nil, errutil.InternalServer("Failed to sign the agent proxy intermediate CA").WithErr(err)
	}
	return intermediate, nil
}

func (s *Service) authorize(ctx context.Context, actor *auth.Identity) (uuid.UUID, error) {
	if !s.deps.License.HasFeature(ctx, actor.OrgID.String(), licensemodels.FeatureSecretsBrokering) {
		return uuid.Nil, errutil.BadRequest("Failed to use secrets brokering due to plan restriction. Upgrade your plan to use the agent proxy.")
	}
	if err := s.deps.Membership.AssertMember(ctx, actor); err != nil {
		return uuid.Nil, err
	}
	return actor.OrgID, nil
}

func (s *Service) rootCA(ctx context.Context, orgID uuid.UUID) (*models.Config, *models.RootCA, error) {
	cipher, err := s.deps.OrgCiphers.OrganizationCipher(ctx, orgID.String())
	if err != nil {
		return nil, nil, err
	}
	// Primary: a lagging replica would send concurrent first requests off to generate keys the lock then discards.
	config, err := s.deps.Configs.FindByOrg(ctx, orgID, pgtx.Primary)
	if err != nil {
		return nil, nil, err
	}
	if config == nil {
		if config, err = s.create(ctx, orgID, cipher); err != nil {
			return nil, nil, err
		}
	}
	certificateDER, err := cipher.Decrypt(config.EncryptedRootCaCertificate)
	if err != nil {
		return nil, nil, errutil.InternalServer("Failed to read the agent proxy root CA").WithErr(err)
	}
	keyDER, err := cipher.Decrypt(config.EncryptedRootCaPrivateKey)
	if err != nil {
		return nil, nil, errutil.InternalServer("Failed to read the agent proxy root CA").WithErr(err)
	}
	ca, err := models.ParseRootCA(certificateDER, keyDER)
	if err != nil {
		return nil, nil, errutil.InternalServer("Failed to read the agent proxy root CA").WithErr(err)
	}
	return config, ca, nil
}

// create generates the key before the transaction; a request that loses the race reads the winner's row.
func (s *Service) create(ctx context.Context, orgID uuid.UUID, cipher Cipher) (*models.Config, error) {
	now := s.deps.Now().UTC().Truncate(time.Millisecond)
	_, certificateDER, keyDER, serial, expiration, err := models.NewRootCA(orgID, now)
	if err != nil {
		return nil, errutil.InternalServer("Failed to create the agent proxy root CA").WithErr(err)
	}
	encryptedCertificate, err := cipher.Encrypt(certificateDER)
	if err != nil {
		return nil, errutil.InternalServer("Failed to create the agent proxy root CA").WithErr(err)
	}
	encryptedKey, err := cipher.Encrypt(keyDER)
	if err != nil {
		return nil, errutil.InternalServer("Failed to create the agent proxy root CA").WithErr(err)
	}
	candidate := &models.Config{
		OrgID: orgID, RootCaKeyAlgorithm: models.KeyAlgorithm, RootCaIssuedAt: now, RootCaExpiration: expiration,
		RootCaSerialNumber: serial, EncryptedRootCaCertificate: encryptedCertificate, EncryptedRootCaPrivateKey: encryptedKey,
	}
	var stored *models.Config
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Configs.LockOrgInit(ctx, orgID); err != nil {
			return err
		}
		existing, err := st.Configs.FindByOrg(ctx, orgID, pgtx.Primary)
		if err != nil {
			return err
		}
		if existing != nil {
			stored = existing
			return nil
		}
		stored, err = st.Configs.Create(ctx, candidate)
		return err
	})
	if err != nil {
		return nil, err
	}
	return stored, nil
}
