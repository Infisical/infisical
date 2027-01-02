package pamprojecttest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/project/models"
	"github.com/infisical/api/internal/domain/pam/project/store"
)

// Fixtures seeds an org with one admin of each kind and a PAM project row. FakeStore implements it.
type Fixtures interface {
	NewOrgWithAdmins(t *testing.T) (orgID uuid.UUID, admins models.OrgAdmins)
	NewPamProject(t *testing.T, orgID uuid.UUID) string
	// SeededAdminCount and TemplateCount read back what the store wrote.
	SeededAdminCount(t *testing.T, projectID string) int
	TemplateCount(t *testing.T, projectID string) int
}

func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("org admins, then seeded into a new project", func(t *testing.T) {
		orgID, want := fx.NewOrgWithAdmins(t)
		if id, err := s.FindNewestLiveID(ctx, orgID); err != nil || id != "" {
			t.Fatalf("FindNewestLiveID before create = %q, %v", id, err)
		}
		admins, err := s.ListOrgAdmins(ctx, orgID)
		if err != nil || len(admins.UserIDs) != 1 || admins.UserIDs[0] != want.UserIDs[0] ||
			len(admins.IdentityIDs) != 1 || len(admins.GroupIDs) != 1 {
			t.Fatalf("admins = %+v, err = %v", admins, err)
		}
		projectID := fx.NewPamProject(t, orgID)
		if id, err := s.FindNewestLiveID(ctx, orgID); err != nil || id != projectID {
			t.Fatalf("FindNewestLiveID = %q, %v; want %q", id, err, projectID)
		}
		if err := s.AddAdmins(ctx, orgID, projectID, admins); err != nil {
			t.Fatal(err)
		}
		if err := s.InsertTemplates(ctx, projectID, models.DefaultTemplates()); err != nil {
			t.Fatal(err)
		}
		if n := fx.SeededAdminCount(t, projectID); n != 3 {
			t.Fatalf("seeded admins = %d", n)
		}
		if n := fx.TemplateCount(t, projectID); n != 16 {
			t.Fatalf("templates = %d", n)
		}
	})
}
