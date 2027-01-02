package service

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/store"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/password"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// CertificateKeys encrypts with the project's certificate KMS key.
type CertificateKeys interface {
	Encrypt(ctx context.Context, projectID string, plainText []byte) ([]byte, error)
	Decrypt(ctx context.Context, projectID string, cipherText []byte) ([]byte, error)
}

type Plans interface {
	HasFeature(ctx context.Context, orgID uuid.UUID, feature license.PlanFeature) bool
}

// EnrollmentRef names a profile attached to an application.
type EnrollmentRef struct {
	ProjectID     string
	ApplicationID uuid.UUID
	ProfileID     uuid.UUID
}

// EnrollmentChange is the outcome of changing an enrollment method; the method set is non-nil.
type EnrollmentChange struct {
	ApplicationName string
	API             *models.APIEnrollment
	EST             *models.ESTEnrollment
	ACME            *models.ACMEEnrollment
}

// EabSecret is a revealed ACME EAB credential.
type EabSecret struct {
	ApplicationName string
	KeyID           string
	Secret          string
}

func (s *Service) findLink(ctx context.Context, ref EnrollmentRef) (*models.Application, *models.Profile, error) {
	app, err := s.mustFind(ctx, ref.ProjectID, ref.ApplicationID)
	if err != nil {
		return nil, nil, err
	}
	link, err := s.deps.Store.FindProfileLink(ctx, ref.ApplicationID, ref.ProfileID)
	if err != nil {
		return nil, nil, err
	}
	if link == nil {
		return nil, nil, models.ProfileNotAttached(ref.ApplicationID, ref.ProfileID)
	}
	return app, link, nil
}

// assertEnrollment loads the application and the attached profile, then checks the actor may take the
// enrollment action, which also needs read or edit on the application.
func (s *Service) assertEnrollment(ctx context.Context, actor *auth.Identity, ref EnrollmentRef, action string) (*models.Application, *models.Profile, error) {
	app, link, err := s.findLink(ctx, ref)
	if err != nil {
		return nil, nil, err
	}
	permission, err := s.ApplicationPermission(ctx, actor, ref.ProjectID, ref.ApplicationID)
	if err != nil {
		return nil, nil, err
	}
	if err := assertRules(permission.Rules, models.ApplicationActionFor(action), models.SubApplication, nil); err != nil {
		return nil, nil, err
	}
	if err := assertRules(permission.Rules, action, models.SubApplicationEnrollment, nil); err != nil {
		return nil, nil, err
	}
	return app, link, nil
}

func (s *Service) checkCAAllows(ctx context.Context, profileID uuid.UUID, enrollmentName string) error {
	caType, err := s.deps.Store.ProfileCAType(ctx, profileID)
	if err != nil {
		return err
	}
	return caType.CheckAllowsEnrollment(enrollmentName)
}

type APIEnrollmentInput struct {
	AutoRenew       bool
	RenewBeforeDays *int
}

func (s *Service) SetAPIEnrollment(ctx context.Context, actor *auth.Identity, ref EnrollmentRef, in APIEnrollmentInput) (*EnrollmentChange, error) {
	app, link, err := s.assertEnrollment(ctx, actor, ref, models.EnrollmentActionEdit)
	if err != nil {
		return nil, err
	}
	config, err := models.NewAPIEnrollment(in.AutoRenew, in.RenewBeforeDays)
	if err != nil {
		return nil, err
	}
	var saved *models.APIEnrollment
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		id, err := upsert(ctx, st.Applications, link, link.APIConfigID, models.EnrollmentMethodAPI,
			func(id uuid.UUID) error { config.ID = id; return st.Applications.UpdateAPIEnrollment(ctx, config) },
			func() (uuid.UUID, error) { return st.Applications.CreateAPIEnrollment(ctx, link.LinkID, config) })
		if err != nil {
			return err
		}
		saved, err = st.Applications.FindAPIEnrollment(ctx, id)
		if err != nil {
			return err
		}
		if saved == nil {
			return errutil.NotFound("API enrollment config not found after upsert.")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &EnrollmentChange{ApplicationName: app.Name(), API: saved}, nil
}

// upsert updates the method's config when the profile has one, else creates it and points the
// attachment at it.
func upsert(ctx context.Context, st store.Store, link *models.Profile, existing *uuid.UUID, method string,
	update func(id uuid.UUID) error, create func() (uuid.UUID, error)) (uuid.UUID, error) {
	if existing != nil {
		return *existing, update(*existing)
	}
	id, err := create()
	if err != nil {
		return uuid.Nil, err
	}
	return id, st.SetProfileEnrollment(ctx, link.LinkID, method, &id)
}

// ClearEnrollment turns a method off; a method that is not on is left as it is.
func (s *Service) ClearEnrollment(ctx context.Context, actor *auth.Identity, ref EnrollmentRef, method string) (string, error) {
	app, link, err := s.assertEnrollment(ctx, actor, ref, models.EnrollmentActionEdit)
	if err != nil {
		return "", err
	}
	configID := map[string]*uuid.UUID{
		models.EnrollmentMethodAPI: link.APIConfigID, models.EnrollmentMethodEST: link.EstConfigID, models.EnrollmentMethodACME: link.AcmeConfigID,
		models.EnrollmentMethodSCEP: link.ScepConfigID,
	}[method]
	if configID == nil {
		return app.Name(), nil
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Applications.SetProfileEnrollment(ctx, link.LinkID, method, nil); err != nil {
			return err
		}
		return st.Applications.DeleteEnrollment(ctx, method, *configID)
	})
	if err != nil {
		return "", err
	}
	return app.Name(), nil
}

type ESTEnrollmentInput struct {
	Passphrase                   string
	DisableBootstrapCAValidation bool
	CAChain                      *string
}

func (s *Service) SetESTEnrollment(ctx context.Context, actor *auth.Identity, ref EnrollmentRef, in ESTEnrollmentInput) (*EnrollmentChange, error) {
	app, link, err := s.assertEnrollment(ctx, actor, ref, models.EnrollmentActionEdit)
	if err != nil {
		return nil, err
	}
	if err := s.checkCAAllows(ctx, ref.ProfileID, "EST"); err != nil {
		return nil, err
	}
	// Enrollment itself is gated by the EST service; refusing here tells an admin instead of a device.
	if !s.deps.Plans.HasFeature(ctx, actor.OrgID, license.FeaturePkiEst) {
		return nil, models.ESTPlanRefusal()
	}
	if err := models.CheckESTPassphrase(in.Passphrase); err != nil {
		return nil, err
	}
	hashed, err := password.Hash(in.Passphrase, s.deps.SaltRounds)
	if err != nil {
		return nil, err
	}
	chainProvided := in.CAChain != nil && *in.CAChain != ""
	config := models.ESTEnrollment{DisableBootstrapCAValidation: in.DisableBootstrapCAValidation, HashedPassphrase: hashed, KeepCAChain: !chainProvided}
	if !in.DisableBootstrapCAValidation && chainProvided {
		if err := models.CheckCAChain(*in.CAChain); err != nil {
			return nil, err
		}
		if config.EncryptedCAChain, err = s.deps.CertificateKeys.Encrypt(ctx, ref.ProjectID, []byte(*in.CAChain)); err != nil {
			return nil, errutil.BadRequest("Failed to process certificate chain: %s", err.Error())
		}
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		id, err := upsert(ctx, st.Applications, link, link.EstConfigID, models.EnrollmentMethodEST,
			func(id uuid.UUID) error { config.ID = id; return st.Applications.UpdateESTEnrollment(ctx, config) },
			func() (uuid.UUID, error) { return st.Applications.CreateESTEnrollment(ctx, link.LinkID, config) })
		config.ID = id
		return err
	})
	if err != nil {
		return nil, err
	}
	return &EnrollmentChange{ApplicationName: app.Name(), EST: &config}, nil
}

// newEabSecret generates an EAB secret and stores its bcrypt hash encrypted, as ACME account binding checks it.
func (s *Service) newEabSecret(ctx context.Context, projectID string) ([]byte, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return nil, errutil.BadRequest("Failed to generate ACME EAB secret: %s", err.Error())
	}
	hash, err := password.Hash(hex.EncodeToString(raw), s.deps.SaltRounds)
	if err != nil {
		return nil, errutil.BadRequest("Failed to generate ACME EAB secret: %s", err.Error())
	}
	encrypted, err := s.deps.CertificateKeys.Encrypt(ctx, projectID, []byte(hash))
	if err != nil {
		return nil, errutil.BadRequest("Failed to generate ACME EAB secret: %s", err.Error())
	}
	return encrypted, nil
}

type ACMEEnrollmentInput struct {
	SkipDNSOwnershipVerification bool
	SkipEabBinding               bool
}

func (s *Service) SetACMEEnrollment(ctx context.Context, actor *auth.Identity, ref EnrollmentRef, in ACMEEnrollmentInput) (*EnrollmentChange, error) {
	app, link, err := s.assertEnrollment(ctx, actor, ref, models.EnrollmentActionEdit)
	if err != nil {
		return nil, err
	}
	if err := s.checkCAAllows(ctx, ref.ProfileID, "ACME"); err != nil {
		return nil, err
	}
	config, err := models.NewACMEEnrollment(in.SkipDNSOwnershipVerification, in.SkipEabBinding)
	if err != nil {
		return nil, err
	}
	if link.AcmeConfigID == nil {
		if config.EncryptedEabSecret, err = s.newEabSecret(ctx, ref.ProjectID); err != nil {
			return nil, err
		}
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		id, err := upsert(ctx, st.Applications, link, link.AcmeConfigID, models.EnrollmentMethodACME,
			func(id uuid.UUID) error { config.ID = id; return st.Applications.UpdateACMEEnrollment(ctx, config) },
			func() (uuid.UUID, error) { return st.Applications.CreateACMEEnrollment(ctx, link.LinkID, config) })
		config.ID = id
		return err
	})
	if err != nil {
		return nil, err
	}
	return &EnrollmentChange{ApplicationName: app.Name(), ACME: &config}, nil
}

func (s *Service) RevealACMEEabSecret(ctx context.Context, actor *auth.Identity, ref EnrollmentRef) (*EabSecret, error) {
	app, link, err := s.assertEnrollment(ctx, actor, ref, models.EnrollmentActionRevealEab)
	if err != nil {
		return nil, err
	}
	if link.AcmeConfigID == nil {
		return nil, models.ACMENotConfigured()
	}
	config, err := s.deps.Store.FindACMEEnrollment(ctx, *link.AcmeConfigID)
	if err != nil {
		return nil, err
	}
	if config == nil || len(config.EncryptedEabSecret) == 0 {
		return nil, models.EabSecretUnavailable()
	}
	secret, err := s.deps.CertificateKeys.Decrypt(ctx, ref.ProjectID, config.EncryptedEabSecret)
	if err != nil {
		return nil, err
	}
	return &EabSecret{ApplicationName: app.Name(), KeyID: config.ID.String(), Secret: base64.RawURLEncoding.EncodeToString(secret)}, nil
}

func (s *Service) RotateACMEEabSecret(ctx context.Context, actor *auth.Identity, ref EnrollmentRef) (string, error) {
	app, link, err := s.assertEnrollment(ctx, actor, ref, models.EnrollmentActionRotateEab)
	if err != nil {
		return "", err
	}
	if link.AcmeConfigID == nil {
		return "", models.ACMENotConfigured()
	}
	secret, err := s.newEabSecret(ctx, ref.ProjectID)
	if err != nil {
		return "", err
	}
	return app.Name(), s.deps.Store.SetACMEEabSecret(ctx, *link.AcmeConfigID, secret)
}
