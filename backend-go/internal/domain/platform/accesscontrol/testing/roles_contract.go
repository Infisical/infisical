package accesscontroltest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RoleFixtures creates what roles belong to and are used by.
type RoleFixtures interface {
	NewOrg() uuid.UUID
	NewSubOrg(rootOrgID uuid.UUID) uuid.UUID
	NewProject(orgID uuid.UUID) string
	// AssignRole gives the role to a new member of the org.
	AssignRole(roleID, orgID uuid.UUID)
}

// RunRolesContract is what every store.Roles must do.
func RunRolesContract(t *testing.T, s store.Roles, fx RoleFixtures) {
	t.Helper()
	ctx := t.Context()
	readSecrets := []casl.Rule{{Action: casl.StringList{"read"}, Subject: casl.StringList{"secrets"}, ActionIsList: true}}

	insert := func(t *testing.T, owner models.RoleOwner, slug string, rules []casl.Rule) *models.Role {
		t.Helper()
		role, err := models.NewRole(models.NewRoleInput{Owner: owner, Name: slug, Slug: slug, Rules: rules}, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		stored, err := s.Insert(ctx, role)
		if err != nil {
			t.Fatal(err)
		}
		return stored
	}
	slugs := func(roles []*models.Role) []string {
		var got []string
		for _, role := range roles {
			got = append(got, role.Slug())
		}
		return got
	}
	equal := func(t *testing.T, got, want []string) {
		t.Helper()
		if len(got) != len(want) {
			t.Fatalf("got %v, want %v", got, want)
		}
		for i := range got {
			if got[i] != want[i] {
				t.Fatalf("got %v, want %v", got, want)
			}
		}
	}

	t.Run("stores the rules packed and reads them back for the owner only", func(t *testing.T) {
		org := fx.NewOrg()
		role := insert(t, models.OrgRoles(org), "biller", readSecrets)

		found, err := s.FindByID(ctx, models.OrgRoles(org), role.ID(), pgtx.Primary)
		if err != nil || found == nil {
			t.Fatalf("got %v, %v", found, err)
		}
		rules, err := found.Rules()
		if err != nil || len(rules) != 1 || rules[0].Action[0] != "read" || rules[0].Subject[0] != "secrets" {
			t.Errorf("got rules %+v, %v", rules, err)
		}
		if custom, err := found.Grant().CustomRules(); err != nil || len(custom) != 1 {
			t.Errorf("expected the role's grant to carry its rule, got %v, %v", custom, err)
		}
		if other, err := s.FindByID(ctx, models.OrgRoles(fx.NewOrg()), role.ID(), pgtx.Primary); err != nil || other != nil {
			t.Errorf("expected another owner not to find it, got %v, %v", other, err)
		}
		if bySlug, err := s.FindBySlug(ctx, models.OrgRoles(org), "biller"); err != nil || bySlug == nil || bySlug.ID() != role.ID() {
			t.Errorf("got %v, %v", bySlug, err)
		}
		if missing, err := s.FindBySlug(ctx, models.OrgRoles(org), "auditor"); err != nil || missing != nil {
			t.Errorf("got %v, %v", missing, err)
		}
	})

	t.Run("lists by owner, by slugs and by projects, ordered by slug", func(t *testing.T) {
		org := fx.NewOrg()
		first, second, third := fx.NewProject(org), fx.NewProject(org), fx.NewProject(org)
		insert(t, models.ProjectRoles(first), "b", nil)
		insert(t, models.ProjectRoles(first), "a", nil)
		insert(t, models.ProjectRoles(second), "c", nil)
		insert(t, models.ProjectRoles(third), "d", nil)
		insert(t, models.OrgRoles(org), "o", nil)

		owned, err := s.ListByOwner(ctx, models.ProjectRoles(first))
		if err != nil {
			t.Fatal(err)
		}
		equal(t, slugs(owned), []string{"a", "b"})

		picked, err := s.FindBySlugs(ctx, models.ProjectRoles(first), []string{"b", "c", "a"})
		if err != nil {
			t.Fatal(err)
		}
		equal(t, slugs(picked), []string{"a", "b"})

		inProjects, err := s.ListByProjects(ctx, []string{first, second})
		if err != nil {
			t.Fatal(err)
		}
		equal(t, slugs(inProjects), []string{"a", "b", "c"})

		if none, err := s.ListByProjects(ctx, nil); err != nil || len(none) != 0 {
			t.Errorf("got %v, %v", none, err)
		}
	})

	t.Run("refuses a second role taking a slug of the same owner", func(t *testing.T) {
		org := fx.NewOrg()
		insert(t, models.OrgRoles(org), "biller", nil)
		other := insert(t, models.OrgRoles(org), "auditor", nil)
		insert(t, models.OrgRoles(fx.NewOrg()), "biller", nil)

		duplicate, _ := models.NewRole(models.NewRoleInput{Owner: models.OrgRoles(org), Name: "x", Slug: "biller"}, time.Now())
		if _, err := s.Insert(ctx, duplicate); err == nil || err.Error() != store.ErrRoleSlugTaken("biller").Error() {
			t.Errorf("got %v", err)
		}

		slug := "biller"
		if err := other.Change(models.RoleChanges{Slug: &slug}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Save(ctx, other); err == nil || err.Error() != store.ErrRoleSlugTaken("biller").Error() {
			t.Errorf("got %v", err)
		}
		owned, _ := s.ListByOwner(ctx, models.OrgRoles(org))
		equal(t, slugs(owned), []string{"auditor", "biller"})
	})

	t.Run("saves changes and refuses deleting a role still assigned", func(t *testing.T) {
		org := fx.NewOrg()
		role := insert(t, models.OrgRoles(org), "biller", readSecrets)
		name, description := "Billing", "Pays"
		if err := role.Change(models.RoleChanges{Name: &name, Description: &description, Rules: []casl.Rule{}}); err != nil {
			t.Fatal(err)
		}
		saved, err := s.Save(ctx, role)
		if err != nil {
			t.Fatal(err)
		}
		record := saved.Record()
		if record.Name != "Billing" || record.Slug != "biller" || record.Description == nil || *record.Description != "Pays" {
			t.Errorf("got %+v", record)
		}
		if rules, err := saved.Rules(); err != nil || len(rules) != 0 {
			t.Errorf("got %v, %v", rules, err)
		}

		fx.AssignRole(role.ID(), org)
		fx.AssignRole(role.ID(), org)
		if count, err := s.CountAssignments(ctx, role.ID()); err != nil || count != 2 {
			t.Errorf("got %d, %v", count, err)
		}
		if err := s.Delete(ctx, saved); err == nil || err.Error() != store.ErrRoleInUse().Error() {
			t.Errorf("got %v", err)
		}
		if kept, _ := s.FindByID(ctx, models.OrgRoles(org), role.ID(), pgtx.Primary); kept == nil {
			t.Error("expected the role to be kept")
		}

		unused := insert(t, models.OrgRoles(org), "unused", nil)
		if err := s.Delete(ctx, unused); err != nil {
			t.Fatal(err)
		}
		if gone, _ := s.FindByID(ctx, models.OrgRoles(org), unused.ID(), pgtx.Primary); gone != nil {
			t.Error("expected the role to be deleted")
		}
	})

	t.Run("finds a project's role by id alone and never an org's", func(t *testing.T) {
		org := fx.NewOrg()
		projectRole := insert(t, models.ProjectRoles(fx.NewProject(org)), "p", nil)
		orgRole := insert(t, models.OrgRoles(org), "o", nil)

		if found, err := s.FindProjectRole(ctx, projectRole.ID()); err != nil || found == nil {
			t.Errorf("got %v, %v", found, err)
		}
		if found, err := s.FindProjectRole(ctx, orgRole.ID()); err != nil || found != nil {
			t.Errorf("got %v, %v", found, err)
		}
	})

	t.Run("counts the org roles of a root org's tree and the roles of one project", func(t *testing.T) {
		root := fx.NewOrg()
		sub := fx.NewSubOrg(root)
		project := fx.NewProject(root)
		insert(t, models.OrgRoles(root), "a", nil)
		insert(t, models.OrgRoles(sub), "b", nil)
		insert(t, models.OrgRoles(fx.NewOrg()), "c", nil)
		insert(t, models.ProjectRoles(project), "d", nil)
		insert(t, models.ProjectRoles(project), "e", nil)

		for _, org := range []uuid.UUID{root, sub} {
			if count, err := s.CountOrgRolesInOrgTree(ctx, org, pgtx.Primary); err != nil || count != 2 {
				t.Errorf("got %d, %v", count, err)
			}
		}
		if count, err := s.CountProjectRoles(ctx, project, pgtx.Primary); err != nil || count != 2 {
			t.Errorf("got %d, %v", count, err)
		}
	})
}
