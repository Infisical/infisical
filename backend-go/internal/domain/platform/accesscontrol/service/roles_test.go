package service

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontroltest "github.com/infisical/api/internal/domain/platform/accesscontrol/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var (
	builtIn     = []string{"admin", "member"}
	readSecrets = []casl.Rule{{Action: casl.StringList{"read"}, Subject: casl.StringList{"secrets"}, ActionIsList: true}}
)

func newRoles() (*Roles, *accesscontroltest.FakeRoles) {
	fake := accesscontroltest.NewFakeRoles()
	return NewRoles(fake), fake
}

func create(t *testing.T, svc *Roles, owner models.RoleOwner, slug string, rules []casl.Rule) *models.Role {
	t.Helper()
	role, err := svc.Create(t.Context(), CreateRoleInput{Owner: owner, Name: slug, Slug: slug, Rules: rules})
	if err != nil {
		t.Fatal(err)
	}
	return role
}

func wantError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Status != status || apiErr.Message != message {
		t.Fatalf("got %v, want %d %q", err, status, message)
	}
}

func TestResolve_BuiltInAndCustomSlugsInOrder(t *testing.T) {
	svc, _ := newRoles()
	owner := models.OrgRoles(uuid.New())
	biller := create(t, svc, owner, "biller", nil)
	create(t, svc, models.OrgRoles(uuid.New()), "auditor", nil)

	resolved, err := svc.Resolve(t.Context(), owner, []string{"biller", "admin"}, builtIn, false)
	if err != nil || len(resolved) != 2 {
		t.Fatalf("got %v, %v", resolved, err)
	}
	if resolved[0].Slug != "biller" || resolved[0].Role == nil || resolved[0].Role.ID() != biller.ID() || !resolved[0].Grant.IsCustom() {
		t.Errorf("got %+v", resolved[0])
	}
	if resolved[1].Slug != "admin" || resolved[1].Role != nil || resolved[1].Grant.IsCustom() {
		t.Errorf("got %+v", resolved[1])
	}
}

func TestResolve_RefusesACustomSlugTheOwnerHasNoRoleFor(t *testing.T) {
	svc, _ := newRoles()
	create(t, svc, models.ProjectRoles("other"), "auditor", nil)

	_, err := svc.Resolve(t.Context(), models.ProjectRoles("p1"), []string{"auditor"}, builtIn, false)
	wantError(t, err, 404, "Specified roles 'auditor' was not found in the project with ID 'p1'")
}

func TestResolve_LeavesOutAnUnresolvedSlugWhenToldTo(t *testing.T) {
	svc, _ := newRoles()
	resolved, err := svc.Resolve(t.Context(), models.OrgRoles(uuid.New()), []string{"missing", "member"}, builtIn, true)
	if err != nil || len(resolved) != 1 || resolved[0].Slug != "member" {
		t.Fatalf("got %v, %v", resolved, err)
	}
}

type noSlugReads struct{ *accesscontroltest.FakeRoles }

func (noSlugReads) FindBySlugs(context.Context, models.RoleOwner, []string) ([]*models.Role, error) {
	return nil, errors.New("custom roles were read")
}

func TestResolve_ReadsNoCustomRoleWhenEverySlugIsBuiltIn(t *testing.T) {
	svc := NewRoles(noSlugReads{accesscontroltest.NewFakeRoles()})
	if _, err := svc.Resolve(t.Context(), models.OrgRoles(uuid.New()), []string{"admin"}, builtIn, false); err != nil {
		t.Fatal(err)
	}
}

// laggingReplica answers replica reads of one role with the copy it froze.
type laggingReplica struct {
	*accesscontroltest.FakeRoles
	frozen *models.Role
}

func (l *laggingReplica) FindByID(ctx context.Context, owner models.RoleOwner, id uuid.UUID, from pgtx.ReadFrom) (*models.Role, error) {
	if from == pgtx.Replica && l.frozen != nil && l.frozen.ID() == id {
		return models.RestoreRole(l.frozen.Record()), nil
	}
	return l.FakeRoles.FindByID(ctx, owner, id, from)
}

func TestUpdate_KeepsAJustMadeChangeWhenTheReplicaLags(t *testing.T) {
	lagging := &laggingReplica{FakeRoles: accesscontroltest.NewFakeRoles()}
	svc := NewRoles(lagging)
	owner := models.OrgRoles(uuid.New())
	role := create(t, svc, owner, "biller", readSecrets)
	lagging.frozen = role
	if _, err := svc.Update(t.Context(), owner, role.ID(), models.RoleChanges{Rules: []casl.Rule{}}); err != nil {
		t.Fatal(err)
	}

	name := "Renamed"
	renamed, err := svc.Update(t.Context(), owner, role.ID(), models.RoleChanges{Name: &name})
	if err != nil {
		t.Fatal(err)
	}
	if rules, _ := renamed.Rules(); len(rules) != 0 || renamed.Name() != "Renamed" {
		t.Errorf("got %q with rules %v", renamed.Name(), rules)
	}
}

func TestCreate_StoresARoleThatResolvesForItsOwnerOnly(t *testing.T) {
	svc, _ := newRoles()
	owner := models.OrgRoles(uuid.New())
	role := create(t, svc, owner, "biller", readSecrets)

	resolved, err := svc.Resolve(t.Context(), owner, []string{"biller"}, builtIn, false)
	if err != nil || len(resolved) != 1 || resolved[0].Role.ID() != role.ID() {
		t.Fatalf("got %v, %v", resolved, err)
	}
	rules, err := role.Rules()
	if err != nil || len(rules) != 1 || rules[0].Subject[0] != "secrets" || rules[0].Action[0] != "read" {
		t.Errorf("got %+v, %v", rules, err)
	}
	if _, err := svc.Resolve(t.Context(), models.OrgRoles(uuid.New()), []string{"biller"}, builtIn, false); err == nil {
		t.Error("expected another owner not to resolve it")
	}
}

func TestCreate_RefusesASlugTheOwnerUsesWhileAnotherOwnerMayTakeIt(t *testing.T) {
	svc, _ := newRoles()
	owner := models.OrgRoles(uuid.New())
	create(t, svc, owner, "biller", nil)

	_, err := svc.Create(t.Context(), CreateRoleInput{Owner: owner, Name: "Again", Slug: "biller"})
	wantError(t, err, 400, "Role with biller already exists")
	if roles, _ := svc.List(t.Context(), owner); len(roles) != 1 {
		t.Errorf("expected one role, got %d", len(roles))
	}
	if elsewhere := create(t, svc, models.OrgRoles(uuid.New()), "biller", nil); elsewhere.Slug() != "biller" {
		t.Errorf("got %q", elsewhere.Slug())
	}
}

func TestCreate_RefusesRulesThatTemplateAnythingButIdentityAttributes(t *testing.T) {
	svc, _ := newRoles()
	owner := models.OrgRoles(uuid.New())
	sneaky := func(placeholder string) []casl.Rule {
		return []casl.Rule{{
			Action: casl.StringList{"read"}, Subject: casl.StringList{"secrets"}, ActionIsList: true,
			Conditions: map[string]any{"environment": placeholder},
		}}
	}
	for _, placeholder := range []string{"{{ user.email }}", "{{{identity.id}}}", "{{& identity.id}}", "{{#if identity.id}}x{{/if}}", "{{identity.id"} {
		_, err := svc.Create(t.Context(), CreateRoleInput{Owner: owner, Name: "Sneaky", Slug: "sneaky", Rules: sneaky(placeholder)})
		wantError(t, err, 400, "Template sanitization failed: Role Creation")
	}
	if roles, _ := svc.List(t.Context(), owner); len(roles) != 0 {
		t.Errorf("expected no role, got %d", len(roles))
	}

	create(t, svc, owner, "own", sneaky("{{identity.metadata.env}}"))
	role := create(t, svc, owner, "plain", nil)
	_, err := svc.Update(t.Context(), owner, role.ID(), models.RoleChanges{Rules: sneaky("{{ user.email }}")})
	wantError(t, err, 400, "Template sanitization failed: Role Update")
	if kept, _ := svc.FindByID(t.Context(), owner, role.ID()); kept == nil {
		t.Fatal("role missing")
	} else if rules, _ := kept.Rules(); len(rules) != 0 {
		t.Errorf("expected the rules unchanged, got %v", rules)
	}
}

func TestCreate_RefusesPastTheOwnersCountCap(t *testing.T) {
	svc, _ := newRoles()
	org := uuid.New()
	owner := models.OrgRoles(org)
	create(t, svc, owner, "a", nil)
	full := errutil.BadRequest("plan limit reached")
	limit := &RoleCountCap{RootOrgID: org, AssertWithin: func(used int) error {
		if used >= 1 {
			return full
		}
		return nil
	}}

	_, err := svc.Create(t.Context(), CreateRoleInput{Owner: owner, Name: "b", Slug: "b", CountCap: limit})
	if !errors.Is(err, full) {
		t.Fatalf("got %v", err)
	}
	if roles, _ := svc.List(t.Context(), owner); len(roles) != 1 {
		t.Errorf("expected one role, got %d", len(roles))
	}
}

func TestUpdate_ChangesOnlyTheFieldsGivenAndRefusesAnotherRolesSlug(t *testing.T) {
	svc, _ := newRoles()
	owner := models.OrgRoles(uuid.New())
	role := create(t, svc, owner, "biller", readSecrets)
	create(t, svc, owner, "auditor", nil)

	name := "Billing"
	renamed, err := svc.Update(t.Context(), owner, role.ID(), models.RoleChanges{Name: &name})
	if err != nil {
		t.Fatal(err)
	}
	if rules, _ := renamed.Rules(); renamed.Name() != "Billing" || renamed.Slug() != "biller" || len(rules) != 1 {
		t.Errorf("got %+v", renamed.Record())
	}

	slug := "auditor"
	_, err = svc.Update(t.Context(), owner, role.ID(), models.RoleChanges{Slug: &slug})
	wantError(t, err, 400, "Role with auditor already exists")
	if kept, _ := svc.FindByID(t.Context(), owner, role.ID()); kept.Slug() != "biller" {
		t.Errorf("expected the slug unchanged, got %q", kept.Slug())
	}
}

func TestUpdateAndDelete_AnswerAnotherOwnersRoleAsNotFound(t *testing.T) {
	svc, _ := newRoles()
	owner := models.OrgRoles(uuid.New())
	role := create(t, svc, owner, "b", nil)
	message := "Role with " + role.ID().String() + " not found"

	name := "C"
	_, err := svc.Update(t.Context(), models.OrgRoles(uuid.New()), role.ID(), models.RoleChanges{Name: &name})
	wantError(t, err, 404, message)
	_, err = svc.Delete(t.Context(), models.OrgRoles(uuid.New()), role.ID())
	wantError(t, err, 404, message)
	if kept, _ := svc.FindByID(t.Context(), owner, role.ID()); kept == nil || kept.Name() != "b" {
		t.Error("expected the role untouched")
	}
}

func TestDelete_RefusesARoleStillAssignedAndKeepsIt(t *testing.T) {
	svc, fake := newRoles()
	org := uuid.New()
	owner := models.OrgRoles(org)
	role := create(t, svc, owner, "b", nil)

	fake.AssignRole(role.ID(), org)
	_, err := svc.Delete(t.Context(), owner, role.ID())
	wantError(t, err, 400, "Role is assigned to 1 identity membership. Re-assign membership role to delete this role.")

	fake.AssignRole(role.ID(), org)
	_, err = svc.Delete(t.Context(), owner, role.ID())
	wantError(t, err, 400, "Role is assigned to 2 identity memberships. Re-assign membership roles to delete this role.")
	if kept, _ := svc.FindByID(t.Context(), owner, role.ID()); kept == nil {
		t.Error("expected the role to be kept")
	}
}

func TestDelete_RemovesAnUnassignedRoleAndReturnsItAsItWas(t *testing.T) {
	svc, _ := newRoles()
	owner := models.OrgRoles(uuid.New())
	role := create(t, svc, owner, "b", readSecrets)

	deleted, err := svc.Delete(t.Context(), owner, role.ID())
	if err != nil || deleted.ID() != role.ID() || deleted.Slug() != "b" {
		t.Fatalf("got %v, %v", deleted, err)
	}
	if gone, _ := svc.FindByID(t.Context(), owner, role.ID()); gone != nil {
		t.Error("expected the role to be deleted")
	}
}
