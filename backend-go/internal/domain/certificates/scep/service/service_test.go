package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/scep/models"
	"github.com/infisical/api/internal/domain/certificates/scep/service"
	sceptest "github.com/infisical/api/internal/domain/certificates/scep/testing"
	"github.com/infisical/api/internal/platform/errutil"
)

func wantError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || e.Message != message {
		t.Fatalf("err = %v, want %d %q", err, status, message)
	}
}

func TestCapabilities(t *testing.T) {
	if got := models.Capabilities(false); got != "POSTPKIOperation\nSHA-256\nSHA-1\nAES\nDES3\nSCEPStandard" {
		t.Fatalf("caps = %q", got)
	}
	if got := models.Capabilities(true); got != "POSTPKIOperation\nSHA-256\nSHA-1\nAES\nDES3\nSCEPStandard\nRenewal" {
		t.Fatalf("caps = %q", got)
	}
}

func TestCACaps(t *testing.T) {
	s := sceptest.NewFakeStore()
	svc := service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{Store: s})
	ctx := context.Background()

	_, err := svc.CACaps(ctx, service.Scope{ProfileID: uuid.New()})
	wantError(t, err, 404, "SCEP profile not found")

	apiProfile := uuid.New()
	s.PutProfile(models.Profile{ID: apiProfile, EnrollmentType: "api"})
	_, err = svc.CACaps(ctx, service.Scope{ProfileID: apiProfile})
	wantError(t, err, 404, "SCEP profile not found")

	appID := uuid.New()
	_, err = svc.CACaps(ctx, service.Scope{ProfileID: apiProfile, ApplicationID: &appID})
	wantError(t, err, 404, "Profile '"+apiProfile.String()+"' is not attached to application '"+appID.String()+"'.")

	configID := uuid.New()
	s.PutConfig(models.Config{ID: configID, AllowCertBasedRenewal: true})
	s.PutBinding(appID, apiProfile, models.ApplicationBinding{ConfigID: &configID})
	caps, err := svc.CACaps(ctx, service.Scope{ProfileID: apiProfile, ApplicationID: &appID})
	if err != nil || caps != models.Capabilities(true) {
		t.Fatalf("caps = %q err = %v", caps, err)
	}

	unconfigured := uuid.New()
	s.PutProfile(models.Profile{ID: unconfigured, EnrollmentType: "scep"})
	caps, err = svc.CACaps(ctx, service.Scope{ProfileID: unconfigured})
	if err != nil || caps != models.Capabilities(false) {
		t.Fatalf("caps without config = %q err = %v", caps, err)
	}
}
