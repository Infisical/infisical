package accesscontroltest

import (
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
)

func slugsOf(grants []models.Grant) []string {
	slugs := make([]string, len(grants))
	for i, grant := range grants {
		slug, ok := grant.BuiltInSlug()
		if !ok {
			slug = "custom"
		}
		slugs[i] = slug
	}
	return slugs
}

func user(id uuid.UUID) models.Actor     { return models.Actor{Kind: models.ActorUser, ID: id} }
func identity(id uuid.UUID) models.Actor { return models.Actor{Kind: models.ActorIdentity, ID: id} }
func group(id uuid.UUID) models.Actor    { return models.Actor{Kind: models.ActorGroup, ID: id} }

// RunGrantsContract is the behaviour every store.Grants must have.
func RunGrantsContract(t *testing.T, s store.Grants, fx GrantFixtures) {
	t.Helper()
	ctx := t.Context()
	now := time.Now()
	past, future := now.Add(-time.Hour), now.Add(time.Hour)
	packedRule := []byte(`[["read","secrets"]]`)

	find := func(t *testing.T, actor models.Actor, scope models.Scope) models.ActorGrants {
		t.Helper()
		grants, err := s.FindActorGrants(ctx, actor, scope)
		if err != nil {
			t.Fatal(err)
		}
		return grants
	}

	t.Run("no membership at the scope holds nothing, even with a privilege there", func(t *testing.T) {
		org := fx.NewOrg()
		project := fx.NewProject(org)
		actor := user(fx.NewUser())
		fx.AddMembership(models.OrgScope(org), actor, true, RoleSeed{Role: "member"})
		fx.AddPrivilege(PrivilegeSeed{Actor: actor, ProjectID: project, Permissions: packedRule})

		grants := find(t, actor, models.ProjectScope(org, project))
		if grants.HasMembership() || len(grants.Active(now)) != 0 {
			t.Fatalf("expected empty grants, got %v", slugsOf(grants.Active(now)))
		}
	})

	t.Run("project scope gathers direct and group memberships, custom roles, privileges and attributes", func(t *testing.T) {
		org := fx.NewOrg()
		project := fx.NewProject(org)
		otherProject := fx.NewProject(org)
		actor := user(fx.NewUser())
		team := fx.NewGroup(org)
		fx.AddToGroup(team, actor)
		custom := fx.NewCustomRole(org, project, "biller", packedRule)

		direct := fx.AddMembership(models.ProjectScope(org, project), actor, true,
			RoleSeed{Role: "member"}, RoleSeed{Role: "admin", IsTemporary: true, EndsAt: &past}, RoleSeed{Role: "custom", CustomRoleID: &custom})
		viaGroup := fx.AddMembership(models.ProjectScope(org, project), group(team), true, RoleSeed{Role: "viewer", IsTemporary: true, EndsAt: &future})
		fx.AddMembership(models.ProjectScope(org, otherProject), actor, true, RoleSeed{Role: "admin"})
		fx.AddMembership(models.OrgScope(org), actor, true, RoleSeed{Role: "no-access"})
		fx.AddMembership(models.ProjectScope(org, project), user(fx.NewUser()), true, RoleSeed{Role: "admin"})

		fx.AddPrivilege(PrivilegeSeed{Actor: actor, ProjectID: project, Permissions: packedRule})
		fx.AddPrivilege(PrivilegeSeed{Actor: actor, ProjectID: project, Permissions: packedRule, IsTemporary: true, EndsAt: &past})
		fx.AddPrivilege(PrivilegeSeed{Actor: actor, ProjectID: otherProject, Permissions: packedRule})
		fx.AddPrivilege(PrivilegeSeed{Actor: actor, OrgID: &org, Permissions: packedRule})
		fx.AddAttribute(org, actor, "team", "payments")
		fx.AddAttribute(fx.NewOrg(), actor, "team", "elsewhere")

		grants := find(t, actor, models.ProjectScope(org, project))

		memberships := grants.Memberships()
		if len(memberships) != 2 {
			t.Fatalf("expected 2 memberships, got %d", len(memberships))
		}
		byID := map[uuid.UUID]models.HeldMembership{memberships[0].ID(): memberships[0], memberships[1].ID(): memberships[1]}
		if byID[direct].ViaGroup() || !byID[viaGroup].ViaGroup() || len(byID[direct].Roles()) != 3 {
			t.Errorf("unexpected memberships: %+v", memberships)
		}
		if byID[direct].Scope() != models.ProjectScope(org, project) || byID[direct].Actor() != actor {
			t.Errorf("unexpected scope or actor: %+v %+v", byID[direct].Scope(), byID[direct].Actor())
		}
		for _, slug := range []string{"member", "biller", "viewer"} {
			if !grants.HasActiveRole(slug, now) {
				t.Errorf("expected active role %q", slug)
			}
		}
		if grants.HasActiveRole("admin", now) || grants.HasActiveRole("no-access", now) {
			t.Error("expected the ended role and the org role to not be active here")
		}
		if privileges := grants.ActivePrivileges(now); len(privileges) != 1 {
			t.Errorf("expected 1 active project privilege, got %d", len(privileges))
		}
		if attributes := grants.AttributeMap(); !reflect.DeepEqual(attributes, map[string]string{"team": "payments"}) {
			t.Errorf("attributes = %v", attributes)
		}
		for _, grant := range grants.Active(now) {
			if !grant.IsCustom() {
				continue
			}
			if rules, err := grant.CustomRules(); err != nil || len(rules) != 1 || rules[0].Subject[0] != "secrets" {
				t.Errorf("custom rules = %+v, %v", rules, err)
			}
		}
	})

	t.Run("org scope reads org privileges and includes an inactive membership", func(t *testing.T) {
		org := fx.NewOrg()
		project := fx.NewProject(org)
		actor := user(fx.NewUser())
		fx.AddMembership(models.OrgScope(org), actor, false, RoleSeed{Role: "member"})
		fx.AddMembership(models.ProjectScope(org, project), actor, true, RoleSeed{Role: "admin"})
		fx.AddPrivilege(PrivilegeSeed{Actor: actor, OrgID: &org, Permissions: packedRule})
		fx.AddPrivilege(PrivilegeSeed{Actor: actor, ProjectID: project, Permissions: packedRule})

		grants := find(t, actor, models.OrgScope(org))
		memberships := grants.Memberships()
		if len(memberships) != 1 || memberships[0].IsActive() {
			t.Fatalf("expected the one inactive org membership, got %+v", memberships)
		}
		if slugs := slugsOf(grants.Active(now)); !reflect.DeepEqual(slugs, []string{"member", "custom"}) {
			t.Errorf("active grants = %v", slugs)
		}
	})

	t.Run("an identity gets its name and attributes, through groups too", func(t *testing.T) {
		org := fx.NewOrg()
		project := fx.NewProject(org)
		bot := identity(fx.NewIdentity(org, "ci-bot"))
		plain := identity(fx.NewIdentity(org, "plain-bot"))
		team := fx.NewGroup(org)
		fx.AddToGroup(team, bot)
		fx.AddMembership(models.ProjectScope(org, project), group(team), true, RoleSeed{Role: "member"})
		fx.AddMembership(models.ProjectScope(org, project), plain, true, RoleSeed{Role: "viewer"})
		fx.AddAttribute(org, bot, "env", "prod")
		fx.AddPrivilege(PrivilegeSeed{Actor: bot, ProjectID: project, Permissions: packedRule})

		grants := find(t, bot, models.ProjectScope(org, project))
		if grants.ActorName() != "ci-bot" || !grants.HasActiveRole("member", now) || len(grants.ActivePrivileges(now)) != 1 {
			t.Errorf("unexpected grants: name %q, active %v", grants.ActorName(), slugsOf(grants.Active(now)))
		}
		if attributes := grants.AttributeMap(); !reflect.DeepEqual(attributes, map[string]string{"env": "prod"}) {
			t.Errorf("attributes = %v", attributes)
		}
		if withoutAttributes := find(t, plain, models.ProjectScope(org, project)); withoutAttributes.ActorName() != "plain-bot" || len(withoutAttributes.AttributeMap()) != 0 {
			t.Errorf("expected the name without attributes, got %q %v", withoutAttributes.ActorName(), withoutAttributes.AttributeMap())
		}
	})

	t.Run("resource scope returns only active memberships of that resource, without privileges or attributes", func(t *testing.T) {
		org := fx.NewOrg()
		project := fx.NewProject(org)
		actor := user(fx.NewUser())
		team := fx.NewGroup(org)
		fx.AddToGroup(team, actor)
		resource := models.ResourceScope(org, project, "pam-folder", uuid.NewString())
		other := models.ResourceScope(org, project, "pam-folder", uuid.NewString())
		fx.AddMembership(models.ProjectScope(org, project), actor, true, RoleSeed{Role: "member"})
		fx.AddMembership(resource, actor, false, RoleSeed{Role: "admin"})
		held := fx.AddMembership(resource, group(team), true, RoleSeed{Role: "viewer"})
		fx.AddMembership(other, actor, true, RoleSeed{Role: "admin"})
		fx.AddPrivilege(PrivilegeSeed{Actor: actor, ProjectID: project, Permissions: packedRule})
		fx.AddAttribute(org, actor, "team", "payments")

		grants := find(t, actor, resource)
		memberships := grants.Memberships()
		if len(memberships) != 1 || memberships[0].ID() != held || memberships[0].Scope() != resource {
			t.Fatalf("unexpected memberships: %+v", memberships)
		}
		if slugs := slugsOf(grants.Active(now)); !reflect.DeepEqual(slugs, []string{"viewer"}) || len(grants.AttributeMap()) != 0 {
			t.Errorf("active grants = %v, attributes = %v", slugs, grants.AttributeMap())
		}
	})

	t.Run("fingerprint is stable and changes with any grant of the actor in the project", func(t *testing.T) {
		org := fx.NewOrg()
		project := fx.NewProject(org)
		actor := user(fx.NewUser())
		bystander := user(fx.NewUser())
		team := fx.NewGroup(org)
		fx.AddToGroup(team, actor)
		fx.AddMembership(models.ProjectScope(org, project), actor, true, RoleSeed{Role: "member"})

		fingerprint := func() string {
			t.Helper()
			value, err := s.FindGrantsFingerprint(ctx, actor, org, project)
			if err != nil || value == "" {
				t.Fatalf("fingerprint: %q, %v", value, err)
			}
			return value
		}
		last := fingerprint()
		if again := fingerprint(); again != last {
			t.Fatal("expected the fingerprint to be stable")
		}

		fx.AddMembership(models.ProjectScope(org, project), bystander, true, RoleSeed{Role: "admin"})
		fx.AddPrivilege(PrivilegeSeed{Actor: bystander, ProjectID: project, Permissions: packedRule})
		fx.AddMembership(models.ProjectScope(org, fx.NewProject(org)), actor, true, RoleSeed{Role: "admin"})
		if unchanged := fingerprint(); unchanged != last {
			t.Fatal("expected other actors and other projects to leave the fingerprint unchanged")
		}

		changes := map[string]func(){
			"org membership": func() { fx.AddMembership(models.OrgScope(org), actor, true, RoleSeed{Role: "member"}) },
			"group membership": func() {
				fx.AddMembership(models.ProjectScope(org, project), group(team), true, RoleSeed{Role: "viewer"})
			},
			"resource membership": func() {
				fx.AddMembership(models.ResourceScope(org, project, "pam-folder", uuid.NewString()), actor, true, RoleSeed{Role: "admin"})
			},
			"privilege": func() { fx.AddPrivilege(PrivilegeSeed{Actor: actor, ProjectID: project, Permissions: packedRule}) },
			"attribute": func() { fx.AddAttribute(org, actor, "team", "payments") },
		}
		for name, change := range changes {
			change()
			next := fingerprint()
			if next == last {
				t.Errorf("expected a new %s to change the fingerprint", name)
			}
			last = next
		}
	})
}
