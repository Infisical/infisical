package pkiapplicationtest

import (
	"bytes"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/store"
)

func runEnrollmentContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := t.Context()
	project, _ := fx.NewProject(t)
	profile := fx.NewProfile(t, project, "enrolled")
	app, err := s.Create(ctx, newApp(t, project, "enrollment", nil))
	if err != nil {
		t.Fatal(err)
	}
	if link, err := s.FindProfileLink(ctx, app.ID(), profile); err != nil || link != nil {
		t.Fatalf("unattached link = %+v, %v", link, err)
	}
	if err := s.AttachProfiles(ctx, app.ID(), []uuid.UUID{profile}); err != nil {
		t.Fatal(err)
	}
	link, err := s.FindProfileLink(ctx, app.ID(), profile)
	if err != nil || link == nil || link.ProfileSlug != "enrolled" || link.APIConfigID != nil {
		t.Fatalf("link = %+v, %v", link, err)
	}

	if caType, err := s.ProfileCAType(ctx, profile); err != nil || caType != "internal" {
		t.Fatalf("CA type without a CA = %q, %v", caType, err)
	}
	fx.SetProfileCA(t, project, profile, "zerossl")
	if caType, err := s.ProfileCAType(ctx, profile); err != nil || caType != "zerossl" {
		t.Fatalf("CA type = %q, %v", caType, err)
	}

	days := 14
	apiID, err := s.CreateAPIEnrollment(ctx, link.LinkID, models.APIEnrollment{AutoRenew: true, RenewBeforeDays: &days})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetProfileEnrollment(ctx, link.LinkID, models.EnrollmentMethodAPI, &apiID); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateAPIEnrollment(ctx, models.APIEnrollment{ID: apiID, AutoRenew: false}); err != nil {
		t.Fatal(err)
	}
	api, err := s.FindAPIEnrollment(ctx, apiID)
	if err != nil || api == nil || api.AutoRenew || api.RenewBeforeDays != nil {
		t.Fatalf("api = %+v, %v", api, err)
	}

	estID, err := s.CreateESTEnrollment(ctx, link.LinkID, models.ESTEnrollment{HashedPassphrase: "hash", EncryptedCAChain: []byte("chain")})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetProfileEnrollment(ctx, link.LinkID, models.EnrollmentMethodEST, &estID); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateESTEnrollment(ctx, models.ESTEnrollment{ID: estID, HashedPassphrase: "hash2", DisableBootstrapCAValidation: true, KeepCAChain: true}); err != nil {
		t.Fatal(err)
	}

	acmeID, err := s.CreateACMEEnrollment(ctx, link.LinkID, models.ACMEEnrollment{SkipEabBinding: true, EncryptedEabSecret: []byte("one")})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetProfileEnrollment(ctx, link.LinkID, models.EnrollmentMethodACME, &acmeID); err != nil {
		t.Fatal(err)
	}
	if err := s.UpdateACMEEnrollment(ctx, models.ACMEEnrollment{ID: acmeID, SkipDNSOwnershipVerification: true}); err != nil {
		t.Fatal(err)
	}
	if err := s.SetACMEEabSecret(ctx, acmeID, []byte("two")); err != nil {
		t.Fatal(err)
	}
	acme, err := s.FindACMEEnrollment(ctx, acmeID)
	if err != nil || acme == nil || !acme.SkipDNSOwnershipVerification || acme.SkipEabBinding || !bytes.Equal(acme.EncryptedEabSecret, []byte("two")) {
		t.Fatalf("acme = %+v, %v", acme, err)
	}

	link, _ = s.FindProfileLink(ctx, app.ID(), profile)
	if link.APIConfigID == nil || *link.APIConfigID != apiID || link.EstConfigID == nil || *link.EstConfigID != estID || link.AcmeConfigID == nil || *link.AcmeConfigID != acmeID {
		t.Fatalf("link after enabling = %+v", link)
	}

	expires := time.Date(2036, 1, 2, 3, 4, 5, 0, time.UTC)
	hashed := "hash"
	scepID, err := s.CreateSCEPEnrollment(ctx, link.LinkID, models.SCEPEnrollment{
		ChallengeType: models.ScepChallengeStatic, HashedChallengePassword: &hashed, IncludeCACertInResponse: true,
		AllowCertBasedRenewal: true, RACertificate: "ra-pem", RACertExpiresAt: expires, EncryptedRAPrivateKey: []byte("ra-key"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SetProfileEnrollment(ctx, link.LinkID, models.EnrollmentMethodSCEP, &scepID); err != nil {
		t.Fatal(err)
	}
	expiry, maxPending := 30, 5
	if err := s.UpdateSCEPEnrollment(ctx, models.SCEPEnrollment{
		ID: scepID, ChallengeType: models.ScepChallengeDynamic, DynamicChallengeExpiryMinutes: &expiry, DynamicChallengeMaxPending: &maxPending,
		RACertificate: "ignored", EncryptedRAPrivateKey: []byte("ignored"),
	}); err != nil {
		t.Fatal(err)
	}
	scep, err := s.FindSCEPEnrollment(ctx, scepID)
	if err != nil || scep == nil {
		t.Fatalf("scep = %+v, %v", scep, err)
	}
	if scep.ChallengeType != models.ScepChallengeDynamic || scep.HashedChallengePassword != nil || scep.IncludeCACertInResponse ||
		scep.AllowCertBasedRenewal || *scep.DynamicChallengeExpiryMinutes != 30 || *scep.DynamicChallengeMaxPending != 5 ||
		scep.RACertificate != "ra-pem" || !scep.RACertExpiresAt.Equal(expires) || !bytes.Equal(scep.EncryptedRAPrivateKey, []byte("ra-key")) {
		t.Fatalf("scep after update = %+v", scep)
	}
	link, _ = s.FindProfileLink(ctx, app.ID(), profile)
	if link.ScepConfigID == nil || *link.ScepConfigID != scepID {
		t.Fatalf("link after enabling scep = %+v", link)
	}

	for method, id := range map[string]uuid.UUID{models.EnrollmentMethodAPI: apiID, models.EnrollmentMethodEST: estID, models.EnrollmentMethodACME: acmeID, models.EnrollmentMethodSCEP: scepID} {
		if err := s.SetProfileEnrollment(ctx, link.LinkID, method, nil); err != nil {
			t.Fatal(err)
		}
		if err := s.DeleteEnrollment(ctx, method, id); err != nil {
			t.Fatal(err)
		}
	}
	link, _ = s.FindProfileLink(ctx, app.ID(), profile)
	if link.APIConfigID != nil || link.EstConfigID != nil || link.AcmeConfigID != nil || link.ScepConfigID != nil {
		t.Fatalf("link after clearing = %+v", link)
	}
	if api, err := s.FindAPIEnrollment(ctx, apiID); err != nil || api != nil {
		t.Fatalf("deleted api = %+v, %v", api, err)
	}
	if acme, err := s.FindACMEEnrollment(ctx, acmeID); err != nil || acme != nil {
		t.Fatalf("deleted acme = %+v, %v", acme, err)
	}
	if scep, err := s.FindSCEPEnrollment(ctx, scepID); err != nil || scep != nil {
		t.Fatalf("deleted scep = %+v, %v", scep, err)
	}
}
