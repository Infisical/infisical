package service

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/password"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Spec: backend/src/services/pki-application/pki-application-enrollment-service.ts setScepEnrollment,
// clearScepEnrollment and backend/src/ee/services/pki-scep/pki-scep-fns.ts.

// SCEPCA is the part of a profile's certificate authority SCEP depends on. KeyAlgorithm and the PEMs are
// empty for an external CA and for an internal one without an active certificate.
type SCEPCA struct {
	KeyAlgorithm      string
	ActiveCertificate string
	ActiveChain       string
}

// SCEPCAs reads the certificate authority a profile issues from.
type SCEPCAs interface {
	// ProfileSCEPCA returns nil when the profile has no certificate authority.
	ProfileSCEPCA(ctx context.Context, projectID string, profileID uuid.UUID) (*SCEPCA, error)
}

type SCEPEnrollmentInput struct {
	Settings          models.SCEPSettings
	ChallengePassword string
	SignRAWithCA      *bool
}

type SCEPChange struct {
	ApplicationName string
	SCEP            models.SCEPEnrollment
}

const raKeyBits = 4096

// scepUnsupportedReason explains why SCEP cannot use the profile's certificate authority, or is nil.
func (s *Service) scepUnsupportedReason(ctx context.Context, projectID string, profileID uuid.UUID) (*string, error) {
	ca, err := s.deps.SCEPCAs.ProfileSCEPCA(ctx, projectID, profileID)
	if err != nil || ca == nil {
		return nil, err
	}
	return models.SCEPUnsupportedReason(ca.KeyAlgorithm, models.ChainHasComposite(ca.ActiveCertificate, ca.ActiveChain)), nil
}

func (s *Service) SetSCEPEnrollment(ctx context.Context, actor *auth.Identity, ref EnrollmentRef, in SCEPEnrollmentInput) (*SCEPChange, error) {
	app, link, err := s.assertEnrollment(ctx, actor, ref, models.EnrollmentActionEdit)
	if err != nil {
		return nil, err
	}
	if err := s.checkCAAllows(ctx, ref.ProfileID, "SCEP"); err != nil {
		return nil, err
	}
	if !s.deps.Plans.HasFeature(ctx, actor.OrgID, license.FeaturePkiScep) {
		return nil, models.SCEPPlanRefusal()
	}
	settings := in.Settings
	if settings.ChallengeType == "" {
		settings.ChallengeType = models.ScepChallengeStatic
	}
	settings.ChallengePasswordSet = in.ChallengePassword != ""
	if err := settings.Check(); err != nil {
		return nil, err
	}
	if settings.IsIntune() {
		// TODO(port): pki-protocols, app-connections — the Intune connection access check, the approval
		// policy check and the CA-signed RA certificate Intune requires.
		return nil, errutil.NotImplemented("Microsoft Intune SCEP validation is not available yet")
	}
	var hashedChallengePassword *string
	if settings.ChallengeType == models.ScepChallengeStatic {
		hashed, err := password.Hash(in.ChallengePassword, s.deps.SaltRounds)
		if err != nil {
			return nil, err
		}
		hashedChallengePassword = &hashed
	}

	reason, err := s.scepUnsupportedReason(ctx, ref.ProjectID, ref.ProfileID)
	if err != nil {
		return nil, err
	}
	if reason != nil {
		return nil, errutil.BadRequest("%s", *reason)
	}
	caType, err := s.deps.Store.ProfileCAType(ctx, ref.ProfileID)
	if err != nil {
		return nil, err
	}
	var existing *models.SCEPEnrollment
	if link.ScepConfigID != nil {
		if existing, err = s.deps.Store.FindSCEPEnrollment(ctx, *link.ScepConfigID); err != nil {
			return nil, err
		}
	}
	signRAWithCA, err := models.CheckRASigning(caType, in.SignRAWithCA, false, existing)
	if err != nil {
		return nil, err
	}

	config := models.SCEPEnrollment{}
	if existing != nil {
		config = *existing
	} else {
		if signRAWithCA {
			// TODO(port): ca-internal — signing the RA certificate needs the CA signer and its key source.
			return nil, errutil.NotImplemented("CA-signed SCEP RA certificates are not available yet")
		}
		raPEM, raKey, expiresAt, err := newSelfSignedRA(models.RASubject(ref.ApplicationID, ref.ProfileID), time.Now())
		if err != nil {
			return nil, err
		}
		encrypted, err := s.deps.CertificateKeys.Encrypt(ctx, ref.ProjectID, raKey)
		if err != nil {
			return nil, err
		}
		config.RACertificate, config.RACertExpiresAt, config.EncryptedRAPrivateKey = raPEM, expiresAt, encrypted
	}
	settings.Apply(&config, hashedChallengePassword, signRAWithCA)

	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		id, err := upsert(ctx, st.Applications, link, link.ScepConfigID, models.EnrollmentMethodSCEP,
			func(uuid.UUID) error { return st.Applications.UpdateSCEPEnrollment(ctx, config) },
			func() (uuid.UUID, error) { return st.Applications.CreateSCEPEnrollment(ctx, link.LinkID, config) })
		config.ID = id
		return err
	})
	if err != nil {
		return nil, err
	}
	return &SCEPChange{ApplicationName: app.Name(), SCEP: config}, nil
}

// newSelfSignedRA generates the RSA 4096 RA key and its self-signed certificate, returning the PEM, the
// PKCS#8 DER key and the expiry.
func newSelfSignedRA(subject string, now time.Time) (string, []byte, time.Time, error) {
	key, err := rsa.GenerateKey(rand.Reader, raKeyBits)
	if err != nil {
		return "", nil, time.Time{}, err
	}
	serial := make([]byte, 16)
	if _, err := rand.Read(serial); err != nil {
		return "", nil, time.Time{}, err
	}
	notAfter := now.AddDate(models.RACertValidityYears, 0, 0)
	template := &x509.Certificate{
		SerialNumber:          new(big.Int).SetBytes(serial),
		Subject:               pkix.Name{CommonName: subject},
		NotBefore:             now,
		NotAfter:              notAfter,
		SignatureAlgorithm:    x509.SHA256WithRSA,
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return "", nil, time.Time{}, err
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return "", nil, time.Time{}, err
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), keyDER, notAfter, nil
}
