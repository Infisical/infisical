package instancetest

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/instance/models"
	"github.com/infisical/api/internal/domain/secretscanning/instance/store"
)

// InTx runs work against the store bound to one transaction, which the creation lock needs.
type InTx func(ctx context.Context, work func(ctx context.Context, s store.Store) error) error

// RunStoreContract is the behaviour every store.Store must have. newOrg returns the ID of an organization
// with no Secret Scanning project.
func RunStoreContract(t *testing.T, s store.Store, inTx InTx, newOrg func(t *testing.T) string) {
	t.Helper()
	ctx := t.Context()

	t.Run("an org without a project has no active project", func(t *testing.T) {
		org := newOrg(t)
		if id, err := s.FindActiveProjectID(ctx, org); id != nil || err != nil {
			t.Fatalf("FindActiveProjectID: %v %v", id, err)
		}
		if projects, err := s.ListProjects(ctx, org); len(projects) != 0 || err != nil {
			t.Fatalf("ListProjects: %v %v", projects, err)
		}
		if p, err := s.FindProject(ctx, uuid.NewString()); p != nil || err != nil {
			t.Fatalf("FindProject: %v %v", p, err)
		}
	})

	t.Run("the newest project is the active one", func(t *testing.T) {
		org := newOrg(t)
		first, err := s.CreateProject(ctx, org, models.NewProjectSlug())
		if err != nil {
			t.Fatal(err)
		}
		second, err := s.CreateProject(ctx, org, models.NewProjectSlug())
		if err != nil {
			t.Fatal(err)
		}
		if first.Name != models.ProjectName || first.OrgID != org {
			t.Fatalf("unexpected project: %+v", first)
		}
		id, err := s.FindActiveProjectID(ctx, org)
		if err != nil || id == nil || *id != second.ID {
			t.Fatalf("FindActiveProjectID: %v %v, want %s", id, err, second.ID)
		}
		projects, err := s.ListProjects(ctx, org)
		if err != nil || len(projects) != 2 || projects[0].ID != second.ID || projects[1].ID != first.ID {
			t.Fatalf("ListProjects: %+v %v", projects, err)
		}
		found, err := s.FindProject(ctx, first.ID)
		if err != nil || found == nil || found.OrgID != org {
			t.Fatalf("FindProject: %+v %v", found, err)
		}
	})

	t.Run("lock and admins", func(t *testing.T) {
		org := newOrg(t)
		err := inTx(ctx, func(ctx context.Context, s store.Store) error {
			if err := s.LockProjectCreation(ctx, org); err != nil {
				return err
			}
			admins, err := s.ListOrgAdmins(ctx, org)
			if err != nil {
				return err
			}
			if len(admins) != 0 {
				t.Errorf("ListOrgAdmins: %v", admins)
			}
			project, err := s.CreateProject(ctx, org, models.NewProjectSlug())
			if err != nil {
				return err
			}
			return s.AddProjectAdmins(ctx, org, project.ID, nil)
		})
		if err != nil {
			t.Fatal(err)
		}
	})
}
