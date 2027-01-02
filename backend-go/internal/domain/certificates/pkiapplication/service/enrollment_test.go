package service_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/service"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/crypto/password"
)

type fakeKeys struct{}

func (fakeKeys) Encrypt(_ context.Context, projectID string, plain []byte) ([]byte, error) {
	return append([]byte(projectID+":"), plain...), nil
}

func (fakeKeys) Decrypt(_ context.Context, projectID string, cipher []byte) ([]byte, error) {
	return bytes.TrimPrefix(cipher, []byte(projectID+":")), nil
}

type fakePlans struct{ est, scep bool }

func (f *fakePlans) HasFeature(_ context.Context, _ uuid.UUID, feature license.PlanFeature) bool {
	switch feature {
	case license.FeaturePkiEst:
		return f.est
	case license.FeaturePkiScep:
		return f.scep
	}
	return false
}

type fakeSCEPCAs struct{ byProfile map[uuid.UUID]*service.SCEPCA }

func (f *fakeSCEPCAs) ProfileSCEPCA(_ context.Context, _ string, profileID uuid.UUID) (*service.SCEPCA, error) {
	return f.byProfile[profileID], nil
}

// enrollmentEnv has an application with one attached profile, on which the actor holds role.
func enrollmentEnv(t *testing.T, role string) (*env, service.EnrollmentRef) {
	t.Helper()
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	e := newEnv(t)
	app := e.create(t, "enroll")
	profile := e.store.AddCertificateProfile(project, "web")
	if err := e.store.AttachProfiles(t.Context(), app.ID(), []uuid.UUID{profile}); err != nil {
		t.Fatal(err)
	}
	e.grantRole(app.ID(), role)
	return e, service.EnrollmentRef{ProjectID: project, ApplicationID: app.ID(), ProfileID: profile}
}

func link(t *testing.T, e *env, ref service.EnrollmentRef) *models.Profile {
	t.Helper()
	l, err := e.store.FindProfileLink(t.Context(), ref.ApplicationID, ref.ProfileID)
	if err != nil || l == nil {
		t.Fatalf("link: %+v %v", l, err)
	}
	return l
}

func TestAPIEnrollment(t *testing.T) {
	t.Run("creates, updates and clears", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		days := 10
		change, err := e.svc.SetAPIEnrollment(t.Context(), e.actor, ref, service.APIEnrollmentInput{AutoRenew: true, RenewBeforeDays: &days})
		if err != nil || change.ApplicationName != "enroll" || !change.API.AutoRenew || *change.API.RenewBeforeDays != 10 {
			t.Fatalf("set: %+v %v", change, err)
		}
		first := change.API.ID
		change, err = e.svc.SetAPIEnrollment(t.Context(), e.actor, ref, service.APIEnrollmentInput{})
		if err != nil || change.API.ID != first || change.API.AutoRenew || change.API.RenewBeforeDays != nil {
			t.Fatalf("update: %+v %v", change, err)
		}
		if l := link(t, e, ref); l.APIConfigID == nil || *l.APIConfigID != first {
			t.Fatalf("link = %+v", l)
		}
		if _, err := e.svc.ClearEnrollment(t.Context(), e.actor, ref, models.EnrollmentMethodAPI); err != nil {
			t.Fatal(err)
		}
		if l := link(t, e, ref); l.APIConfigID != nil {
			t.Fatal("config still linked")
		}
		if api, _ := e.store.FindAPIEnrollment(t.Context(), first); api != nil {
			t.Fatal("config not deleted")
		}
		if name, err := e.svc.ClearEnrollment(t.Context(), e.actor, ref, models.EnrollmentMethodAPI); err != nil || name != "enroll" {
			t.Fatalf("clearing again = %q %v", name, err)
		}
	})
	t.Run("refuses auto-renewal without a window", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		_, err := e.svc.SetAPIEnrollment(t.Context(), e.actor, ref, service.APIEnrollmentInput{AutoRenew: true})
		assertError(t, err, 400, "renewBeforeDays is required when autoRenew is true.")
		if link(t, e, ref).APIConfigID != nil {
			t.Fatal("state changed")
		}
	})
	t.Run("refuses an operator, who can only read enrollment", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleOperator)
		_, err := e.svc.SetAPIEnrollment(t.Context(), e.actor, ref, service.APIEnrollmentInput{})
		assertError(t, err, 403, "")
		if link(t, e, ref).APIConfigID != nil {
			t.Fatal("state changed")
		}
	})
	t.Run("refuses a missing application or an unattached profile", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		missing := ref
		missing.ApplicationID = uuid.New()
		_, err := e.svc.SetAPIEnrollment(t.Context(), e.actor, missing, service.APIEnrollmentInput{})
		assertError(t, err, 404, "not found")
		unattached := ref
		unattached.ProfileID = uuid.New()
		_, err = e.svc.ClearEnrollment(t.Context(), e.actor, unattached, models.EnrollmentMethodAPI)
		assertError(t, err, 404, "Profile '"+unattached.ProfileID.String()+"' is not attached to application '"+ref.ApplicationID.String()+"'.")
	})
}

const testChain = `-----BEGIN CERTIFICATE-----
MIIBeTCCAR+gAwIBAgIUW2yYkK5wZ9x7HkNf8Zr6w3lDkX0wCgYIKoZIzj0EAwIw
-----END CERTIFICATE-----`

func TestESTEnrollment(t *testing.T) {
	t.Run("hashes the passphrase and keeps the stored chain when none is sent", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		change, err := e.svc.SetESTEnrollment(t.Context(), e.actor, ref, service.ESTEnrollmentInput{Passphrase: "correct horse", DisableBootstrapCAValidation: true})
		if err != nil || !change.EST.DisableBootstrapCAValidation {
			t.Fatalf("set: %+v %v", change, err)
		}
		stored, ok := e.store.ESTEnrollment(change.EST.ID)
		if !ok {
			t.Fatal("not stored")
		}
		if match, _ := password.Compare("correct horse", stored.HashedPassphrase); !match {
			t.Fatal("passphrase not hashed with bcrypt")
		}
		if l := link(t, e, ref); l.EstConfigID == nil || *l.EstConfigID != change.EST.ID {
			t.Fatalf("link = %+v", l)
		}
	})
	t.Run("refuses a plan without EST", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		e.plans.est = false
		_, err := e.svc.SetESTEnrollment(t.Context(), e.actor, ref, service.ESTEnrollmentInput{Passphrase: "correct horse"})
		assertError(t, err, 400, "Failed to enable EST enrollment due to plan restriction. Upgrade plan to use EST.")
		if link(t, e, ref).EstConfigID != nil {
			t.Fatal("state changed")
		}
	})
	t.Run("refuses a CA that only supports API enrollment", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		e.store.SetProfileCAType(ref.ProfileID, "aws-acm-public-ca")
		_, err := e.svc.SetESTEnrollment(t.Context(), e.actor, ref, service.ESTEnrollmentInput{Passphrase: "correct horse"})
		assertError(t, err, 400, "AWS ACM Public CA certificate authorities only support API enrollment, so EST can't be enabled for this profile. Use API enrollment instead.")
	})
	t.Run("refuses a short passphrase and a malformed chain", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		_, err := e.svc.SetESTEnrollment(t.Context(), e.actor, ref, service.ESTEnrollmentInput{Passphrase: "short"})
		assertError(t, err, 400, "EST passphrase must be at least 8 characters.")
		chain := testChain
		_, err = e.svc.SetESTEnrollment(t.Context(), e.actor, ref, service.ESTEnrollmentInput{Passphrase: "correct horse", CAChain: &chain})
		assertError(t, err, 400, "Failed to process certificate chain: Failed to parse certificate chain")
		if link(t, e, ref).EstConfigID != nil {
			t.Fatal("state changed")
		}
	})
}

func TestACMEEnrollment(t *testing.T) {
	t.Run("creates with an EAB secret that can be revealed and rotated", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		change, err := e.svc.SetACMEEnrollment(t.Context(), e.actor, ref, service.ACMEEnrollmentInput{SkipEabBinding: true})
		if err != nil || !change.ACME.SkipEabBinding {
			t.Fatalf("set: %+v %v", change, err)
		}
		revealed, err := e.svc.RevealACMEEabSecret(t.Context(), e.actor, ref)
		if err != nil || revealed.KeyID != change.ACME.ID.String() {
			t.Fatalf("reveal: %+v %v", revealed, err)
		}
		hash, err := base64.RawURLEncoding.DecodeString(revealed.Secret)
		if err != nil || !bytes.HasPrefix(hash, []byte("$2b$")) {
			t.Fatalf("secret is not a base64url bcrypt hash: %q", revealed.Secret)
		}

		if _, err := e.svc.SetACMEEnrollment(t.Context(), e.actor, ref, service.ACMEEnrollmentInput{SkipDNSOwnershipVerification: true}); err != nil {
			t.Fatal(err)
		}
		again, _ := e.svc.RevealACMEEabSecret(t.Context(), e.actor, ref)
		if again.Secret != revealed.Secret {
			t.Fatal("updating the flags must keep the EAB secret")
		}
		if _, err := e.svc.RotateACMEEabSecret(t.Context(), e.actor, ref); err != nil {
			t.Fatal(err)
		}
		rotated, _ := e.svc.RevealACMEEabSecret(t.Context(), e.actor, ref)
		if rotated.Secret == revealed.Secret {
			t.Fatal("rotation kept the secret")
		}
	})
	t.Run("refuses skipping both checks", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		_, err := e.svc.SetACMEEnrollment(t.Context(), e.actor, ref, service.ACMEEnrollmentInput{SkipDNSOwnershipVerification: true, SkipEabBinding: true})
		assertError(t, err, 400, "cannot both be enabled")
		if link(t, e, ref).AcmeConfigID != nil {
			t.Fatal("state changed")
		}
	})
	t.Run("reveal and rotate need ACME configured", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		_, err := e.svc.RevealACMEEabSecret(t.Context(), e.actor, ref)
		assertError(t, err, 404, "ACME enrollment is not configured for this profile.")
		_, err = e.svc.RotateACMEEabSecret(t.Context(), e.actor, ref)
		assertError(t, err, 404, "ACME enrollment is not configured for this profile.")
	})
	t.Run("an operator can neither reveal nor rotate", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		if _, err := e.svc.SetACMEEnrollment(t.Context(), e.actor, ref, service.ACMEEnrollmentInput{}); err != nil {
			t.Fatal(err)
		}
		e.grantRole(ref.ApplicationID, models.RoleOperator)
		_, err := e.svc.RevealACMEEabSecret(t.Context(), e.actor, ref)
		assertError(t, err, 403, "")
		_, err = e.svc.RotateACMEEabSecret(t.Context(), e.actor, ref)
		assertError(t, err, 403, "")
	})
	t.Run("refuses a ZeroSSL CA", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		e.store.SetProfileCAType(ref.ProfileID, "zerossl")
		_, err := e.svc.SetACMEEnrollment(t.Context(), e.actor, ref, service.ACMEEnrollmentInput{})
		assertError(t, err, 400, "ZeroSSL certificate authorities only support API enrollment, so ACME can't be enabled for this profile.")
	})
}
