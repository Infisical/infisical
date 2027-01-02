package models_test

import (
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func assertErr(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Status != status || apiErr.Name != name || apiErr.Message != message {
		t.Fatalf("want %d %s %q, got %+v", status, name, message, err)
	}
}

func TestAssertUsableBy(t *testing.T) {
	orgID := uuid.New()
	project := models.New(models.NewInput{OrgID: orgID, Name: "p", Type: models.TypeSecretManager}, time.Now())

	assertErr(t, project.AssertUsableBy(uuid.New(), ""), http.StatusForbidden, "PermissionDenied",
		"This project does not belong to your selected organization.")
	assertErr(t, project.AssertUsableBy(orgID, models.TypeKMS), http.StatusBadRequest, "BadRequest",
		"The project is of type secret-manager. Operations of type kms are not allowed.")
	assertErr(t, project.AssertUsableBy(uuid.New(), models.TypeKMS), http.StatusForbidden, "PermissionDenied",
		"This project does not belong to your selected organization.")
	if err := project.AssertUsableBy(orgID, models.TypeSecretManager); err != nil {
		t.Fatal(err)
	}
	if err := project.AssertUsableBy(orgID, ""); err != nil {
		t.Fatal(err)
	}
}

func TestNew_Slug(t *testing.T) {
	chosen := models.New(models.NewInput{OrgID: uuid.New(), Name: "Payments", Slug: "payments", Type: models.TypeSecretManager}, time.Now())
	if chosen.Slug() != "payments" || !chosen.HasChosenSlug() {
		t.Fatalf("chosen slug: %q %v", chosen.Slug(), chosen.HasChosenSlug())
	}
	in := models.NewInput{OrgID: uuid.New(), Name: "Payments API", Type: models.TypeSecretManager}
	first, second := models.New(in, time.Now()), models.New(in, time.Now())
	if !strings.HasPrefix(first.Slug(), "payments-api-") || first.Slug() == second.Slug() || first.HasChosenSlug() {
		t.Fatalf("generated slugs: %q %q", first.Slug(), second.Slug())
	}
}

func TestAssertSlugFree(t *testing.T) {
	now := time.Now()
	if err := models.AssertSlugFree("payments", nil, now); err != nil {
		t.Fatal(err)
	}
	pending := now.Add(time.Hour)
	assertErr(t, models.AssertSlugFree("payments", &pending, now), http.StatusBadRequest, "BadRequest",
		"Project slug 'payments' is held by a pending-deletion project. Permanently delete that project first, then retry.")
	purging := now.Add(-time.Hour)
	assertErr(t, models.AssertSlugFree("payments", &purging, now), http.StatusBadRequest, "BadRequest",
		"Project slug 'payments' is held by a project that is being permanently deleted. Try again in a few minutes.")
}

func TestDeletionLifecycle(t *testing.T) {
	now := time.Now()
	orgID := uuid.New()
	protect := true
	protected := models.New(models.NewInput{OrgID: orgID, Name: "p", Type: models.TypeSecretManager, HasDeleteProtection: &protect}, now)
	assertErr(t, protected.AssertDeletable(), http.StatusForbidden, "PermissionDenied", "Project delete protection is enabled")

	project := models.New(models.NewInput{OrgID: orgID, Name: "p", Slug: "p", Type: models.TypeSecretManager}, now)
	if err := project.AssertDeletable(); err != nil {
		t.Fatal(err)
	}
	assertErr(t, project.AssertDeletedInOrg(orgID), http.StatusNotFound, "NotFound",
		"Deleted project with ID '"+project.ID()+"' not found")

	if !project.SoftDelete(false, true, models.DeletedBy{Type: "user", ID: uuid.New()}, now) {
		t.Fatal("want a grace period")
	}
	if project.Slug() != "p" || !project.DeleteAfter().Equal(now.Add(models.SoftDeleteGraceDays*24*time.Hour)) {
		t.Fatalf("soft deleted: %+v", project.Record())
	}
	if err := project.AssertDeletedInOrg(orgID); err != nil {
		t.Fatal(err)
	}
	assertErr(t, project.AssertDeletedInOrg(uuid.New()), http.StatusNotFound, "NotFound",
		"Deleted project with ID '"+project.ID()+"' not found")
	if err := project.AssertRestorable(now); err != nil {
		t.Fatal(err)
	}
	project.Expire(now)
	assertErr(t, project.AssertRestorable(now), http.StatusBadRequest, "BadRequest",
		"Cannot restore project: its deletion grace period has already elapsed.")
	if project.Slug() == "p" {
		t.Fatal("expiry keeps the slug")
	}

	hard := models.New(models.NewInput{OrgID: orgID, Name: "h", Slug: "h", Type: models.TypeSecretManager}, now)
	if hard.SoftDelete(true, true, models.DeletedBy{Type: "user", ID: uuid.New()}, now) || hard.Slug() == "h" || !hard.DeleteAfter().Equal(now) {
		t.Fatalf("hard delete: %+v", hard.Record())
	}
}
