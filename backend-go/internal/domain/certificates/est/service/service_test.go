package service_test

import (
	"context"
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"golang.org/x/crypto/bcrypt"

	"github.com/infisical/api/internal/domain/certificates/est/models"
	"github.com/infisical/api/internal/domain/certificates/est/service"
	esttest "github.com/infisical/api/internal/domain/certificates/est/testing"
	"github.com/infisical/api/internal/platform/errutil"
)

func hashed(t *testing.T, secret string) string {
	t.Helper()
	h, err := bcrypt.GenerateFromPassword([]byte(secret), bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	return string(h)
}

func basic(user, secret string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+secret))
}

func newService(t *testing.T) (*service.Service, *esttest.FakeStore) {
	svc, s, _ := newServiceWithDeps(t)
	return svc, s
}

func newServiceWithDeps(t *testing.T) (*service.Service, *esttest.FakeStore, *fakeDeps) {
	s := esttest.NewFakeStore()
	d := newFakeDeps()
	svc := service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: s, CAs: d, Plans: d, Certificates: d, Chains: d, Signer: d,
	})
	return svc, s, d
}

var testCAID = uuid.New()

func config(t *testing.T, enabled bool) *models.Config {
	return models.RestoreConfig(models.ConfigRecord{Enabled: enabled, HashedPassphrase: hashed(t, "passphrase"), DisableBootstrapValidation: true})
}

func wantError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || e.Message != message {
		t.Fatalf("err = %v, want %d %q", err, status, message)
	}
}

func TestEnrollAuthentication(t *testing.T) {
	svc, s := newService(t)
	profileID := uuid.New()
	s.PutProfile(models.Profile{ID: profileID, ProjectID: "p", CaID: &testCAID, EnrollmentType: "est", Config: config(t, true)})
	disabledTemplate := uuid.New()
	s.PutTemplate(models.Template{ID: disabledTemplate, ProjectID: "p", Config: config(t, false)})
	apiProfile := uuid.New()
	s.PutProfile(models.Profile{ID: apiProfile, ProjectID: "p", EnrollmentType: "api", Config: config(t, true)})

	cases := []struct {
		name          string
		identifier    string
		authorization string
		status        int
		message       string
	}{
		{"unknown identifier", uuid.NewString(), basic("u", "passphrase"), 404, "Certificate template or profile not found"},
		{"non-uuid identifier", "not-a-uuid", basic("u", "passphrase"), 404, "Certificate template or profile not found"},
		{"profile that does not enroll over EST", apiProfile.String(), basic("u", "passphrase"), 404, "Certificate template or profile not found"},
		{"disabled template", disabledTemplate.String(), basic("u", "passphrase"), 400, "EST is disabled"},
		{"empty credential", profileID.String(), "Basic ", 401, "Missing HTTP credentials"},
		{"no password", profileID.String(), basic("user", ""), 400, "No password provided"},
		{"wrong password", profileID.String(), basic("user", "nope"), 401, "Invalid credentials"},
		{"right password", profileID.String(), basic("any-user", "passphrase"), 501, "EST enrollment is not available yet"},
		{"password containing a colon is the last segment", profileID.String(), basic("u", "pass:passphrase"), 501, "EST enrollment is not available yet"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := svc.Enroll(context.Background(), service.EnrollInput{
				Scope: service.Scope{Identifier: tc.identifier}, Authorization: tc.authorization, CSR: "csr",
			})
			wantError(t, err, tc.status, tc.message)
		})
	}
}

func TestEnrollWithoutAuthorizationChallengesBeforeLookup(t *testing.T) {
	svc, _ := newService(t)
	_, err := svc.Enroll(context.Background(), service.EnrollInput{Scope: service.Scope{Identifier: uuid.NewString()}, CSR: "csr"})
	if !errors.Is(err, service.ErrAuthenticationRequired) {
		t.Fatalf("err = %v", err)
	}
}

func TestApplicationScope(t *testing.T) {
	svc, s := newService(t)
	profileID, appID := uuid.New(), uuid.New()
	enroll := func(app uuid.UUID) error {
		_, err := svc.Enroll(context.Background(), service.EnrollInput{
			Scope: service.Scope{ApplicationID: app, ProfileID: profileID}, Authorization: basic("u", "passphrase"), CSR: "csr",
		})
		return err
	}
	wantError(t, enroll(appID), 404, "Certificate profile with ID '"+profileID.String()+"' not found. List your organization's certificate profiles with GET /api/v1/cert-manager/certificate-profiles to find the right ID.")
	s.PutProfile(models.Profile{ID: profileID, ProjectID: "p", CaID: &testCAID, EnrollmentType: "api"})
	wantError(t, enroll(appID), 404, "Profile '"+profileID.String()+"' is not attached to application '"+appID.String()+"'.")
	s.PutBinding(appID, profileID, models.ApplicationBinding{})
	wantError(t, enroll(appID), 404, "EST configuration not found for this Application/Profile pair.")
	configID := uuid.New()
	s.PutBinding(appID, profileID, models.ApplicationBinding{ConfigID: &configID})
	wantError(t, enroll(appID), 404, "EST configuration not found.")
	s.PutBinding(appID, profileID, models.ApplicationBinding{ConfigID: &configID, Config: config(t, true)})
	wantError(t, enroll(appID), 501, "EST enrollment is not available yet")
}

func TestCACertsNeedsNoCredentials(t *testing.T) {
	svc, s := newService(t)
	_, err := svc.CACerts(context.Background(), service.Scope{Identifier: uuid.NewString()})
	wantError(t, err, 404, "Certificate template or profile not found")
	templateID := uuid.New()
	s.PutTemplate(models.Template{ID: templateID, ProjectID: "p", Config: config(t, false)})
	_, err = svc.CACerts(context.Background(), service.Scope{Identifier: templateID.String()})
	wantError(t, err, 400, "EST is disabled")
}
