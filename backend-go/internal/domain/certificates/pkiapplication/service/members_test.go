package service_test

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/service"
	license "github.com/infisical/api/internal/domain/platform/license/models"
)

func discard() *slog.Logger { return slog.New(slog.DiscardHandler) }

func capped(limit license.PlanLimit, n int) license.ResourceLimits {
	plan, err := license.PlanFromJSON([]byte(fmt.Sprintf(`{%q: %d}`, limit, n)))
	if err != nil {
		panic(err)
	}
	return license.ResourceLimitsFromPlan(plan)
}

type fakeDirectory struct {
	details   map[uuid.UUID]models.MemberDetails
	usernames map[string]uuid.UUID
}

func (f *fakeDirectory) Details(_ context.Context, _ models.MemberKind, ids []uuid.UUID) (map[uuid.UUID]models.MemberDetails, error) {
	found := map[uuid.UUID]models.MemberDetails{}
	for _, id := range ids {
		if d, ok := f.details[id]; ok {
			found[id] = d
		}
	}
	return found, nil
}

func (f *fakeDirectory) UserIDsByUsername(_ context.Context, usernames []string) (map[string]uuid.UUID, error) {
	found := map[string]uuid.UUID{}
	for _, name := range usernames {
		if id, ok := f.usernames[name]; ok {
			found[name] = id
		}
	}
	return found, nil
}

// projectUser adds a user holding access to the project and the organization.
func (e *env) projectUser(email string) uuid.UUID {
	id := uuid.New()
	e.store.AddOrgMember(e.actor.OrgID, models.MemberUser, id, true)
	e.store.AddProjectMember(project, models.MemberUser, id)
	e.directory.usernames[email] = id
	first := "Ada"
	e.directory.details[id] = models.UserDetails(&first, nil, &email, email)
	return id
}

func (e *env) ref(app *models.Application, kind models.MemberKind, id uuid.UUID) service.MemberRef {
	return service.MemberRef{ProjectID: project, ApplicationID: app.ID(), Kind: kind, ActorID: id}
}

func TestAddMember(t *testing.T) {
	t.Run("adds a project identity with its details", func(t *testing.T) {
		e := newEnv(t)
		app := e.create(t, "web")
		id := uuid.New()
		e.store.AddOrgMember(e.actor.OrgID, models.MemberIdentity, id, true)
		e.store.AddProjectMember(project, models.MemberIdentity, id)
		name := "ci"
		e.directory.details[id] = models.MemberDetails{Kind: models.MemberIdentity, Name: &name}

		view, err := e.svc.AddMember(t.Context(), e.actor, e.ref(app, models.MemberIdentity, id), models.RoleOperator)
		if err != nil {
			t.Fatal(err)
		}
		if view.Role != models.RoleOperator || view.ApplicationName != "web" || view.Details == nil || *view.Details.Name != "ci" {
			t.Fatalf("unexpected member: %+v", view)
		}
		if e.store.MembershipCount(app.ID()) != 2 {
			t.Fatalf("want creator and new member, got %d", e.store.MembershipCount(app.ID()))
		}
	})

	t.Run("a user in the project through a group can be added", func(t *testing.T) {
		e := newEnv(t)
		app := e.create(t, "web")
		user, group := uuid.New(), uuid.New()
		e.store.AddOrgMember(e.actor.OrgID, models.MemberGroup, group, true)
		e.store.AddGroupMember(group, models.MemberUser, user)
		e.store.AddProjectMember(project, models.MemberGroup, group)
		if _, err := e.svc.AddMember(t.Context(), e.actor, e.ref(app, models.MemberUser, user), models.RoleAuditor); err != nil {
			t.Fatal(err)
		}
	})

	rejections := []struct {
		name    string
		setup   func(e *env, app *models.Application) (service.MemberRef, string)
		status  int
		message string
	}{
		{"unknown role", func(e *env, app *models.Application) (service.MemberRef, string) {
			return e.ref(app, models.MemberUser, e.projectUser("a@b.com")), "owner"
		}, 400, "Unknown application role 'owner'. Expected one of: admin, operator, auditor."},
		{"not in the organization", func(e *env, app *models.Application) (service.MemberRef, string) {
			return e.ref(app, models.MemberUser, uuid.New()), models.RoleOperator
		}, 400, "The actor is not a member of this organization. Invite them to the organization first."},
		{"deactivated in the organization", func(e *env, app *models.Application) (service.MemberRef, string) {
			id := uuid.New()
			e.store.AddOrgMember(e.actor.OrgID, models.MemberUser, id, false)
			return e.ref(app, models.MemberUser, id), models.RoleOperator
		}, 400, "The actor is deactivated in this organization."},
		{"not in the project", func(e *env, app *models.Application) (service.MemberRef, string) {
			id := uuid.New()
			e.store.AddOrgMember(e.actor.OrgID, models.MemberIdentity, id, true)
			return e.ref(app, models.MemberIdentity, id), models.RoleOperator
		}, 400, "This machine identity can't be added here yet."},
		{"already a member", func(e *env, app *models.Application) (service.MemberRef, string) {
			return e.ref(app, models.MemberUser, e.actor.ActorID), models.RoleOperator
		}, 400, "This user is already a member of this Application."},
		{"missing application", func(e *env, _ *models.Application) (service.MemberRef, string) {
			return service.MemberRef{ProjectID: project, ApplicationID: uuid.New(), Kind: models.MemberUser, ActorID: uuid.New()}, models.RoleOperator
		}, 404, "not found"},
		{"operator may not add members", func(e *env, app *models.Application) (service.MemberRef, string) {
			e.grantRole(app.ID(), models.RoleOperator)
			return e.ref(app, models.MemberUser, e.projectUser("a@b.com")), models.RoleOperator
		}, 403, ""},
	}
	for _, tc := range rejections {
		t.Run("refuses "+tc.name+" and leaves members unchanged", func(t *testing.T) {
			e := newEnv(t)
			app := e.create(t, "web")
			e.store.AddOrgMember(e.actor.OrgID, models.MemberUser, e.actor.ActorID, true)
			e.store.AddProjectMember(project, models.MemberUser, e.actor.ActorID)
			ref, role := tc.setup(e, app)
			_, err := e.svc.AddMember(t.Context(), e.actor, ref, role)
			assertError(t, err, tc.status, tc.message)
			if n := e.store.MembershipCount(app.ID()); n != 1 {
				t.Fatalf("members changed: %d", n)
			}
		})
	}

	t.Run("refuses past the member cap", func(t *testing.T) {
		e := newEnv(t)
		app := e.create(t, "web")
		e.svc = service.New(t.Context(), discard(), e.deps(fakeLimits{limits: capped(license.LimitPkiMembersPerApplication, 1)}))
		_, err := e.svc.AddMember(t.Context(), e.actor, e.ref(app, models.MemberUser, e.projectUser("a@b.com")), models.RoleOperator)
		assertError(t, err, 400, "This application already has the maximum of 1 members.")
		if n := e.store.MembershipCount(app.ID()); n != 1 {
			t.Fatalf("members changed: %d", n)
		}
	})
}

func TestAddUserMembers(t *testing.T) {
	e := newEnv(t)
	app := e.create(t, "web")
	byID := e.projectUser("one@example.com")
	byEmail := e.projectUser("two@example.com")
	outsider := uuid.New()
	e.directory.usernames["outsider@example.com"] = outsider

	result, err := e.svc.AddUserMembers(t.Context(), e.actor, service.AddUsersInput{
		ProjectID: project, ApplicationID: app.ID(),
		UserIDs: []uuid.UUID{byID, e.actor.ActorID, byID},
		Emails:  []string{"two@example.com", "missing@example.com", "outsider@example.com", "one@example.com"},
		Role:    models.RoleOperator,
	})
	if err != nil {
		t.Fatal(err)
	}
	var added []uuid.UUID
	for _, m := range result.Memberships {
		added = append(added, m.ActorID)
	}
	if !slices.Equal(added, []uuid.UUID{byID, byEmail}) {
		t.Fatalf("added %v", added)
	}
	if !slices.Equal(result.Unresolved, []string{"missing@example.com", e.actor.ActorID.String(), "outsider@example.com"}) {
		t.Fatalf("unresolved %v", result.Unresolved)
	}
	if len(result.Skipped) != 0 {
		t.Fatalf("skipped %v", result.Skipped)
	}

	again, err := e.svc.AddUserMembers(t.Context(), e.actor, service.AddUsersInput{
		ProjectID: project, ApplicationID: app.ID(), Emails: []string{"two@example.com"}, Role: models.RoleOperator,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(again.Memberships) != 0 || !slices.Equal(again.Skipped, []string{"two@example.com"}) {
		t.Fatalf("second add: %+v", again)
	}

	t.Run("refuses an unknown role before anything else", func(t *testing.T) {
		_, err := e.svc.AddUserMembers(t.Context(), e.actor, service.AddUsersInput{ProjectID: project, ApplicationID: uuid.New(), Role: "custom"})
		assertError(t, err, 400, "Unknown application role 'custom'.")
	})
}

func TestUpdateAndRemoveMember(t *testing.T) {
	e := newEnv(t)
	app := e.create(t, "web")
	user := e.projectUser("a@b.com")
	if _, err := e.svc.AddMember(t.Context(), e.actor, e.ref(app, models.MemberUser, user), models.RoleOperator); err != nil {
		t.Fatal(err)
	}

	t.Run("refuses an unknown role and keeps the old one", func(t *testing.T) {
		_, err := e.svc.UpdateMemberRole(t.Context(), e.actor, e.ref(app, models.MemberUser, user), "owner")
		assertError(t, err, 400, "Unknown application role")
		m, _ := e.store.FindMember(t.Context(), project, app.ID(), models.MemberUser, user)
		if m.Role != models.RoleOperator {
			t.Fatalf("role changed to %s", m.Role)
		}
	})

	t.Run("refuses a missing member", func(t *testing.T) {
		missing := uuid.New()
		_, err := e.svc.UpdateMemberRole(t.Context(), e.actor, e.ref(app, models.MemberGroup, missing), models.RoleAdmin)
		assertError(t, err, 404, "No application membership found for group '"+missing.String()+"' on application '"+app.ID().String()+"'.")
	})

	t.Run("making a user an auditor drops it from the approvers", func(t *testing.T) {
		view, err := e.svc.UpdateMemberRole(t.Context(), e.actor, e.ref(app, models.MemberUser, user), models.RoleAuditor)
		if err != nil {
			t.Fatal(err)
		}
		if view.Role != models.RoleAuditor || !slices.Contains(e.approvals.removedApprovers, user) {
			t.Fatalf("role %s, approvers removed %v", view.Role, e.approvals.removedApprovers)
		}
	})

	t.Run("lists the members of a kind", func(t *testing.T) {
		views, err := e.svc.ListMembers(t.Context(), e.actor, project, app.ID(), models.MemberUser)
		if err != nil || len(views) != 2 {
			t.Fatalf("list: %v %v", views, err)
		}
		identities, err := e.svc.ListMembers(t.Context(), e.actor, project, app.ID(), models.MemberIdentity)
		if err != nil || len(identities) != 0 {
			t.Fatalf("identities: %v %v", identities, err)
		}
	})

	t.Run("removes the member and its approver entries", func(t *testing.T) {
		e.approvals.removedApprovers = nil
		view, err := e.svc.RemoveMember(t.Context(), e.actor, e.ref(app, models.MemberUser, user))
		if err != nil {
			t.Fatal(err)
		}
		if view.Details == nil || *view.Details.Email != "a@b.com" || !slices.Contains(e.approvals.removedApprovers, user) {
			t.Fatalf("removed %+v", view)
		}
		if m, _ := e.store.FindMember(t.Context(), project, app.ID(), models.MemberUser, user); m != nil {
			t.Fatal("member still present")
		}
	})
}
