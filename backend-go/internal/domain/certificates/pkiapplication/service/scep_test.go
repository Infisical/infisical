package service_test

import (
	"bytes"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"testing"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/service"
	"github.com/infisical/api/internal/platform/crypto/password"
)

func staticSCEP(challengePassword string) service.SCEPEnrollmentInput {
	return service.SCEPEnrollmentInput{
		Settings:          models.SCEPSettings{IncludeCACertInResponse: true},
		ChallengePassword: challengePassword,
	}
}

func scepOf(t *testing.T, e *env, ref service.EnrollmentRef) *models.SCEPEnrollment {
	t.Helper()
	l := link(t, e, ref)
	if l.ScepConfigID == nil {
		return nil
	}
	config, err := e.store.FindSCEPEnrollment(t.Context(), *l.ScepConfigID)
	if err != nil {
		t.Fatal(err)
	}
	return config
}

func TestSCEPEnrollment(t *testing.T) {
	t.Run("creates a self-signed RA certificate once, keeps it across updates and clears", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		change, err := e.svc.SetSCEPEnrollment(t.Context(), e.actor, ref, staticSCEP("secret-password"))
		if err != nil || change.ApplicationName != "enroll" || change.SCEP.ChallengeType != models.ScepChallengeStatic {
			t.Fatalf("set: %+v %v", change, err)
		}
		stored := scepOf(t, e, ref)
		if stored == nil || stored.ID != change.SCEP.ID || !stored.AllowCertBasedRenewal || !stored.IncludeCACertInResponse || stored.SignRAWithCA {
			t.Fatalf("stored = %+v", stored)
		}
		if ok, _ := password.Compare("secret-password", *stored.HashedChallengePassword); !ok {
			t.Fatal("challenge password not hashed")
		}
		block, _ := pem.Decode([]byte(stored.RACertificate))
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			t.Fatal(err)
		}
		if cert.Subject.CommonName != models.RASubject(ref.ApplicationID, ref.ProfileID) || cert.IsCA ||
			cert.KeyUsage != x509.KeyUsageDigitalSignature|x509.KeyUsageKeyEncipherment || cert.NotAfter.Year()-cert.NotBefore.Year() != 10 {
			t.Fatalf("RA certificate = %+v", cert)
		}
		key, err := x509.ParsePKCS8PrivateKey(bytes.TrimPrefix(stored.EncryptedRAPrivateKey, []byte(project+":")))
		if err != nil || !cert.PublicKey.(*rsa.PublicKey).Equal(key.(*rsa.PrivateKey).Public()) {
			t.Fatalf("RA key does not match: %v", err)
		}

		expiry := 30
		dynamic := service.SCEPEnrollmentInput{Settings: models.SCEPSettings{ChallengeType: models.ScepChallengeDynamic, DynamicChallengeExpiryMinutes: &expiry}}
		change, err = e.svc.SetSCEPEnrollment(t.Context(), e.actor, ref, dynamic)
		if err != nil || change.SCEP.ID != stored.ID {
			t.Fatalf("update: %+v %v", change, err)
		}
		updated := scepOf(t, e, ref)
		if updated.RACertificate != stored.RACertificate || updated.ChallengeType != models.ScepChallengeDynamic ||
			*updated.DynamicChallengeExpiryMinutes != 30 || *updated.DynamicChallengeMaxPending != 100 || updated.IncludeCACertInResponse ||
			updated.HashedChallengePassword == nil {
			t.Fatalf("updated = %+v", updated)
		}

		if _, err := e.svc.ClearEnrollment(t.Context(), e.actor, ref, models.EnrollmentMethodSCEP); err != nil {
			t.Fatal(err)
		}
		if scepOf(t, e, ref) != nil {
			t.Fatal("config still linked")
		}
		if config, _ := e.store.FindSCEPEnrollment(t.Context(), stored.ID); config != nil {
			t.Fatal("config not deleted")
		}
	})

	refusals := []struct {
		name    string
		setup   func(e *env, ref service.EnrollmentRef)
		in      service.SCEPEnrollmentInput
		status  int
		message string
	}{
		{"an organization whose plan lacks SCEP", func(e *env, _ service.EnrollmentRef) { e.plans.scep = false }, staticSCEP("secret-password"),
			400, "Failed to enable SCEP enrollment due to plan restriction. Upgrade plan to use SCEP."},
		{"a CA that only supports API enrollment", func(e *env, ref service.EnrollmentRef) { e.store.SetProfileCAType(ref.ProfileID, "zerossl") }, staticSCEP("secret-password"),
			400, "ZeroSSL certificate authorities only support API enrollment, so SCEP can't be enabled for this profile. Use API enrollment instead."},
		{"a static challenge without a password", nil, staticSCEP(""), 400, "challengePassword is required for static SCEP challenges."},
		{"certificate-based renewal with Intune", nil, service.SCEPEnrollmentInput{Settings: models.SCEPSettings{ChallengeType: models.ScepChallengeMicrosoftIntune, AllowCertBasedRenewal: new(true)}},
			400, "Certificate-based renewal cannot be enabled with Microsoft Intune validation, because renewals would skip Intune's per-request validation."},
		{"Intune without a connection", nil, service.SCEPEnrollmentInput{Settings: models.SCEPSettings{ChallengeType: models.ScepChallengeMicrosoftIntune}},
			400, "A Microsoft Intune connection is required for Microsoft Intune SCEP validation."},
		{"a CA with a composite key", func(e *env, ref service.EnrollmentRef) {
			e.scepCAs.byProfile[ref.ProfileID] = &service.SCEPCA{KeyAlgorithm: "MLDSA65-ECDSA-P256-SHA512"}
		}, staticSCEP("secret-password"), 400, *models.SCEPUnsupportedReason("MLDSA65-ECDSA-P256-SHA512", false)},
		{"a CA-signed RA certificate from an external CA", func(e *env, ref service.EnrollmentRef) { e.store.SetProfileCAType(ref.ProfileID, "digicert") },
			service.SCEPEnrollmentInput{Settings: models.SCEPSettings{ChallengeType: models.ScepChallengeDynamic}, SignRAWithCA: new(true)},
			400, "CA-signed SCEP RA certificates are not supported for 'digicert' certificate authorities."},
	}
	for _, tc := range refusals {
		t.Run("refuses "+tc.name+", changing nothing", func(t *testing.T) {
			e, ref := enrollmentEnv(t, models.RoleAdmin)
			if tc.setup != nil {
				tc.setup(e, ref)
			}
			_, err := e.svc.SetSCEPEnrollment(t.Context(), e.actor, ref, tc.in)
			assertError(t, err, tc.status, tc.message)
			if scepOf(t, e, ref) != nil {
				t.Fatal("state changed")
			}
		})
	}

	t.Run("refuses changing the RA signing of an existing enrollment, changing nothing", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleAdmin)
		if _, err := e.svc.SetSCEPEnrollment(t.Context(), e.actor, ref, staticSCEP("secret-password")); err != nil {
			t.Fatal(err)
		}
		before := scepOf(t, e, ref)
		in := staticSCEP("other-password")
		in.SignRAWithCA = new(true)
		_, err := e.svc.SetSCEPEnrollment(t.Context(), e.actor, ref, in)
		assertError(t, err, 400, "Signing the RA certificate with the CA cannot be changed for an existing SCEP enrollment. Disable SCEP enrollment and set it up again to change it.")
		if after := scepOf(t, e, ref); *after.HashedChallengePassword != *before.HashedChallengePassword || after.SignRAWithCA {
			t.Fatalf("state changed: %+v", after)
		}
	})
	t.Run("refuses an operator, who can only read enrollment", func(t *testing.T) {
		e, ref := enrollmentEnv(t, models.RoleOperator)
		_, err := e.svc.SetSCEPEnrollment(t.Context(), e.actor, ref, staticSCEP("secret-password"))
		assertError(t, err, 403, "")
		if scepOf(t, e, ref) != nil {
			t.Fatal("state changed")
		}
	})
}
