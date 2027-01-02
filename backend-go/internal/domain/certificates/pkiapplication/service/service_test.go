package service_test

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/service"
	pkiapplicationtest "github.com/infisical/api/internal/domain/certificates/pkiapplication/testing"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const project = "project-id"

type fakeProjectPermissions struct {
	rules   []casl.Rule
	isAdmin bool
}

func (f *fakeProjectPermissions) ProjectPermission(context.Context, *auth.Identity, string) (*service.ProjectPermission, error) {
	ability, err := casl.NewAbility(f.rules)
	if err != nil {
		return nil, err
	}
	return &service.ProjectPermission{Rules: ability, IsAdmin: f.isAdmin}, nil
}

type fakeMembership struct {
	access    *service.ProjectAccess
	orgMember bool
}

func (f *fakeMembership) FindProjectAccess(context.Context, *auth.Identity, string) (*service.ProjectAccess, error) {
	return f.access, nil
}

func (f *fakeMembership) AssertOrgMember(context.Context, *auth.Identity) error {
	if !f.orgMember {
		return errutil.Forbidden("not in org")
	}
	return nil
}

type fakeGrants struct{ byApp map[uuid.UUID]models.Grants }

func (f *fakeGrants) ApplicationGrants(_ context.Context, _ *auth.Identity, _ string, id uuid.UUID) (models.Grants, error) {
	return f.byApp[id], nil
}

type fakeLimits struct{ limits license.ResourceLimits }

func (f fakeLimits) ResourceLimits(context.Context, uuid.UUID) (license.ResourceLimits, error) {
	return f.limits, nil
}

type fakeApprovals struct {
	purged           []uuid.UUID
	removedApprovers []uuid.UUID
}

func (f *fakeApprovals) RemoveApplicationApprover(_ context.Context, _ *pgtx.Tx, _ string, _ uuid.UUID, userID, groupID *uuid.UUID) error {
	for _, id := range []*uuid.UUID{userID, groupID} {
		if id != nil {
			f.removedApprovers = append(f.removedApprovers, *id)
		}
	}
	return nil
}

func (f *fakeApprovals) PurgeApplication(_ context.Context, _ *pgtx.Tx, id uuid.UUID) error {
	f.purged = append(f.purged, id)
	return nil
}

type fakeAlerts struct {
	store    *pkiapplicationtest.FakeStore
	resource []string
}

func (f *fakeAlerts) DeleteForResource(_ context.Context, _ *pgtx.Tx, resourceType, id string) error {
	f.resource = append(f.resource, resourceType+":"+id)
	return nil
}

func (f *fakeAlerts) DeleteByIDs(_ context.Context, _ *pgtx.Tx, ids []string) error {
	f.store.RemoveAlerts(ids)
	return nil
}

type env struct {
	svc        *service.Service
	store      *pkiapplicationtest.FakeStore
	project    *fakeProjectPermissions
	membership *fakeMembership
	grants     *fakeGrants
	approvals  *fakeApprovals
	alerts     *fakeAlerts
	directory  *fakeDirectory
	plans      *fakePlans
	scepCAs    *fakeSCEPCAs
	actor      *auth.Identity
}

func allow(subject string, actions ...string) casl.Rule {
	return casl.Rule{Action: actions, Subject: casl.StringList{subject}}
}

func newEnv(t *testing.T) *env {
	t.Helper()
	fake := pkiapplicationtest.NewFakeStore()
	e := &env{
		store: fake,
		project: &fakeProjectPermissions{rules: []casl.Rule{
			allow("certificate-application", "create", "list", "read"),
			allow("certificate-profiles", "manage-application-attachments"),
		}},
		membership: &fakeMembership{access: &service.ProjectAccess{IsMember: true}, orgMember: true},
		grants:     &fakeGrants{byApp: map[uuid.UUID]models.Grants{}},
		approvals:  &fakeApprovals{},
		alerts:     &fakeAlerts{store: fake},
		directory:  &fakeDirectory{details: map[uuid.UUID]models.MemberDetails{}, usernames: map[string]uuid.UUID{}},
		plans:      &fakePlans{est: true, scep: true},
		scepCAs:    &fakeSCEPCAs{byProfile: map[uuid.UUID]*service.SCEPCA{}},
		actor:      &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
	}
	fake.AddProject(project, e.actor.OrgID)
	e.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), e.deps(fakeLimits{limits: license.NoResourceLimits()}))
	return e
}

func (e *env) deps(limits service.Limits) *service.Deps {
	return &service.Deps{
		Store:              e.store,
		Tx:                 pgtx.NewInMemoryRunner(service.Stores{Applications: e.store}, e.store.Snapshot),
		ProjectPermissions: e.project,
		ProjectMembership:  e.membership,
		ApplicationGrants:  e.grants,
		Limits:             limits,
		Approvals:          e.approvals,
		Alerts:             e.alerts,
		Members:            e.directory,
		CertificateKeys:    fakeKeys{},
		Plans:              e.plans,
		SCEPCAs:            e.scepCAs,
		SaltRounds:         4,
	}
}

func (e *env) grantRole(id uuid.UUID, role string) {
	e.grants.byApp[id] = models.Grants{
		Memberships: []models.Membership{{ID: uuid.New(), ActorUserID: &e.actor.ActorID, Roles: []models.MembershipRole{{Role: role}}}},
		ActiveRoles: []models.HeldRole{{Slug: role}},
	}
}

func (e *env) create(t *testing.T, name string) *models.Application {
	t.Helper()
	app, err := e.svc.Create(t.Context(), e.actor, service.CreateInput{ProjectID: project, Name: name})
	if err != nil {
		t.Fatal(err)
	}
	e.grantRole(app.ID(), models.RoleAdmin)
	return app
}

func assertError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) {
		t.Fatalf("expected an API error, got %v", err)
	}
	if apiErr.Status != status || !strings.Contains(apiErr.Message, message) {
		t.Fatalf("got %d %q, want %d %q", apiErr.Status, apiErr.Message, status, message)
	}
}

func count(t *testing.T, e *env) int {
	t.Helper()
	n, err := e.store.Count(t.Context(), project, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func TestCreate(t *testing.T) {
	t.Run("creates the application with the creator as admin member and attaches profiles", func(t *testing.T) {
		e := newEnv(t)
		profile := e.store.AddCertificateProfile(project, "web")
		app, err := e.svc.Create(t.Context(), e.actor, service.CreateInput{ProjectID: project, Name: "web", ProfileIDs: []uuid.UUID{profile}})
		if err != nil {
			t.Fatal(err)
		}
		if e.store.MembershipCount(app.ID()) != 1 {
			t.Fatal("creator membership missing")
		}
		profiles, _ := e.store.ListProfiles(t.Context(), app.ID())
		if len(profiles) != 1 || profiles[0].ProfileSlug != "web" {
			t.Fatalf("profiles: %+v", profiles)
		}
	})

	t.Run("refusals create nothing", func(t *testing.T) {
		e := newEnv(t)
		e.create(t, "taken")
		foreign := e.store.AddCertificateProfile("other-project", "foreign")
		cases := []struct {
			name    string
			prepare func()
			in      service.CreateInput
			status  int
			message string
		}{
			{"duplicate name", func() {}, service.CreateInput{ProjectID: project, Name: "taken"}, 400,
				"An application with name 'taken' already exists in this organization."},
			{"profile of another project", func() {}, service.CreateInput{ProjectID: project, Name: "new", ProfileIDs: []uuid.UUID{foreign}}, 400,
				"One or more profileIds do not belong to this organization."},
			{"no create permission", func() { e.project.rules = nil }, service.CreateInput{ProjectID: project, Name: "new"}, 403,
				"You are not allowed to create on certificate-application"},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				tc.prepare()
				_, err := e.svc.Create(t.Context(), e.actor, tc.in)
				assertError(t, err, tc.status, tc.message)
				if count(t, e) != 1 {
					t.Fatalf("state changed: %d applications", count(t, e))
				}
			})
		}
	})

	t.Run("a profile the actor may not attach refuses the create", func(t *testing.T) {
		e := newEnv(t)
		e.project.rules = []casl.Rule{allow("certificate-application", "create")}
		profile := e.store.AddCertificateProfile(project, "locked")
		_, err := e.svc.Create(t.Context(), e.actor, service.CreateInput{ProjectID: project, Name: "new", ProfileIDs: []uuid.UUID{profile}})
		assertError(t, err, 403, "You are not allowed to manage-application-attachments on certificate-profiles")
		if count(t, e) != 0 {
			t.Fatal("application created")
		}
	})
}

func TestListMembership(t *testing.T) {
	setup := func(t *testing.T, isAdmin bool) (*env, uuid.UUID, uuid.UUID) {
		e := newEnv(t)
		joined := e.create(t, "joined").ID()
		other := e.create(t, "other").ID()
		if err := e.store.DeleteMemberships(t.Context(), other); err != nil {
			t.Fatal(err)
		}
		e.project.isAdmin = isAdmin
		return e, joined, other
	}
	list := func(t *testing.T, e *env, onlyMember bool) map[uuid.UUID]bool {
		result, err := e.svc.List(t.Context(), e.actor, service.ListInput{
			ProjectID: project, OnlyMember: onlyMember,
			Filter: models.ListFilter{Limit: 20, OrderBy: models.OrderByName, OrderDirection: models.Ascending},
		})
		if err != nil {
			t.Fatal(err)
		}
		if result.Total != len(result.Applications) {
			t.Fatalf("total %d for %d rows", result.Total, len(result.Applications))
		}
		flags := map[uuid.UUID]bool{}
		for _, app := range result.Applications {
			flags[app.Application.ID] = app.IsMember
		}
		return flags
	}

	t.Run("an admin sees every application, each flagged by whether they are a member", func(t *testing.T) {
		e, joined, other := setup(t, true)
		flags := list(t, e, false)
		if len(flags) != 2 || !flags[joined] || flags[other] {
			t.Fatalf("flags: %v", flags)
		}
	})
	t.Run("an admin asking for their applications only gets the ones they are a member of", func(t *testing.T) {
		e, joined, _ := setup(t, true)
		flags := list(t, e, true)
		if len(flags) != 1 || !flags[joined] {
			t.Fatalf("flags: %v", flags)
		}
	})
	t.Run("a non-admin only sees applications they are a member of, all flagged as joined", func(t *testing.T) {
		e, joined, _ := setup(t, false)
		flags := list(t, e, false)
		if len(flags) != 1 || !flags[joined] {
			t.Fatalf("flags: %v", flags)
		}
	})
	t.Run("a non-member with no applications gets an empty page", func(t *testing.T) {
		e, joined, _ := setup(t, false)
		_ = e.store.DeleteMemberships(t.Context(), joined)
		if flags := list(t, e, false); len(flags) != 0 {
			t.Fatalf("flags: %v", flags)
		}
	})
}

func TestApplicationPermission(t *testing.T) {
	t.Run("a member gets the rules of its role", func(t *testing.T) {
		e := newEnv(t)
		app := e.create(t, "app")
		e.grantRole(app.ID(), models.RoleAuditor)
		if _, err := e.svc.GetByID(t.Context(), e.actor, project, app.ID()); err != nil {
			t.Fatal(err)
		}
		err := e.svc.AssertApplication(t.Context(), e.actor, project, app.ID(), models.SubApplication, models.ActionEdit)
		assertError(t, err, 403, "You are not allowed to edit on certificate-application")
	})
	t.Run("a project admin with no role gets the project-admin rules", func(t *testing.T) {
		e := newEnv(t)
		app := e.create(t, "app")
		e.grants.byApp[app.ID()] = models.Grants{}
		e.membership.access = &service.ProjectAccess{IsAdmin: true, IsMember: true}
		if err := e.svc.AssertApplication(t.Context(), e.actor, project, app.ID(), models.SubApplication, models.ActionManageProfiles); err != nil {
			t.Fatal(err)
		}
		err := e.svc.AssertApplication(t.Context(), e.actor, project, app.ID(), models.SubApplication, models.ActionDelete)
		assertError(t, err, 403, "You are not allowed to delete on certificate-application")
	})
	t.Run("a non-member is refused", func(t *testing.T) {
		e := newEnv(t)
		app := e.create(t, "app")
		e.grants.byApp[app.ID()] = models.Grants{}
		_, err := e.svc.GetByID(t.Context(), e.actor, project, app.ID())
		assertError(t, err, 403, "You are not a member of this certificate-application.")
	})
	t.Run("a custom role is refused and an unknown one is not found", func(t *testing.T) {
		e := newEnv(t)
		app := e.create(t, "app")
		e.grants.byApp[app.ID()] = models.Grants{Memberships: []models.Membership{{ID: uuid.New()}}, ActiveRoles: []models.HeldRole{{Slug: "custom", Custom: true}}}
		_, err := e.svc.GetByID(t.Context(), e.actor, project, app.ID())
		assertError(t, err, 400, "Custom resource-level roles are not supported yet")
		e.grants.byApp[app.ID()] = models.Grants{Memberships: []models.Membership{{ID: uuid.New()}}, ActiveRoles: []models.HeldRole{{Slug: "viewer"}}}
		_, err = e.svc.GetByID(t.Context(), e.actor, project, app.ID())
		assertError(t, err, 404, "Application role 'viewer' not found")
	})
	t.Run("a delegated token keeps only what its scopes list", func(t *testing.T) {
		e := newEnv(t)
		app := e.create(t, "app")
		e.actor.OAuthClientID = "client"
		e.actor.OAuthScopes = []string{models.OAuthScopeCertificateManagerRead}
		if _, err := e.svc.GetByID(t.Context(), e.actor, project, app.ID()); err != nil {
			t.Fatal(err)
		}
		_, err := e.svc.Update(t.Context(), e.actor, service.UpdateInput{ProjectID: project, ID: app.ID(), Name: ptr("renamed")})
		assertError(t, err, 403, "You are not allowed to edit on certificate-application")
		if got, _ := e.store.FindByID(t.Context(), app.ID()); got.Name() != "app" {
			t.Fatal("renamed")
		}
	})
	t.Run("an application of another project is not found before any permission check", func(t *testing.T) {
		e := newEnv(t)
		app := e.create(t, "app")
		e.grants.byApp[app.ID()] = models.Grants{}
		_, err := e.svc.GetByID(t.Context(), e.actor, "other-project", app.ID())
		assertError(t, err, 404, "Application with id '"+app.ID().String()+"' not found.")
	})
}

func ptr(s string) *string { return &s }

func TestUpdate(t *testing.T) {
	e := newEnv(t)
	app := e.create(t, "app")
	e.create(t, "taken")
	_, err := e.svc.Update(t.Context(), e.actor, service.UpdateInput{ProjectID: project, ID: app.ID(), Name: ptr("taken")})
	assertError(t, err, 400, "An application with name 'taken' already exists in this organization.")
	updated, err := e.svc.Update(t.Context(), e.actor, service.UpdateInput{ProjectID: project, ID: app.ID(), SetDescription: true, Description: ptr("about")})
	if err != nil || updated.Name() != "app" || *updated.Record().Description != "about" {
		t.Fatalf("update: %+v %v", updated, err)
	}
	cleared, err := e.svc.Update(t.Context(), e.actor, service.UpdateInput{ProjectID: project, ID: app.ID(), SetDescription: true})
	if err != nil || cleared.Record().Description != nil {
		t.Fatalf("clear: %+v %v", cleared, err)
	}
}

func TestDelete(t *testing.T) {
	t.Run("removes memberships, approvals and the alerts left with nothing to watch", func(t *testing.T) {
		e := newEnv(t)
		app := e.create(t, "app")
		kept := e.create(t, "kept")
		onlyThis := e.store.AddAlert(project, models.AlertResourceCertManager, map[string]any{"applicationIds": []any{app.ID().String()}})
		shared := e.store.AddAlert(project, models.AlertResourceCertManager, map[string]any{"applicationIds": []any{app.ID().String(), kept.ID().String()}})
		syncAlert := e.store.AddAlert(project, models.AlertResourcePkiSync, map[string]any{"applicationIds": []any{strings.ToUpper(app.ID().String())}})
		if _, err := e.svc.Delete(t.Context(), e.actor, project, app.ID()); err != nil {
			t.Fatal(err)
		}
		if got, _ := e.store.FindByID(t.Context(), app.ID()); got != nil {
			t.Fatal("application still there")
		}
		if e.store.MembershipCount(app.ID()) != 0 || len(e.approvals.purged) != 1 {
			t.Fatal("memberships or approvals left")
		}
		left := strings.Join(e.store.AlertIDs(), ",")
		if strings.Contains(left, onlyThis) || strings.Contains(left, syncAlert) || !strings.Contains(left, shared) {
			t.Fatalf("alerts left: %s", left)
		}
		if len(e.alerts.resource) != 1 || e.alerts.resource[0] != models.AlertResourceApplication+":"+app.ID().String() {
			t.Fatalf("resource alerts: %v", e.alerts.resource)
		}
	})
	t.Run("an operator cannot delete and nothing changes", func(t *testing.T) {
		e := newEnv(t)
		app := e.create(t, "app")
		e.grantRole(app.ID(), models.RoleOperator)
		_, err := e.svc.Delete(t.Context(), e.actor, project, app.ID())
		assertError(t, err, 403, "You are not allowed to delete on certificate-application")
		if got, _ := e.store.FindByID(t.Context(), app.ID()); got == nil || e.store.MembershipCount(app.ID()) != 1 {
			t.Fatal("state changed")
		}
	})
}

func TestProfiles(t *testing.T) {
	t.Run("attaching skips profiles already attached", func(t *testing.T) {
		e := newEnv(t)
		e.membership.access = &service.ProjectAccess{IsAdmin: true, IsMember: true}
		app := e.create(t, "app")
		a := e.store.AddCertificateProfile(project, "a")
		b := e.store.AddCertificateProfile(project, "b")
		if _, _, err := e.svc.AttachProfiles(t.Context(), e.actor, project, app.ID(), []uuid.UUID{a}); err != nil {
			t.Fatal(err)
		}
		profiles, _, err := e.svc.AttachProfiles(t.Context(), e.actor, project, app.ID(), []uuid.UUID{a, b})
		if err != nil || len(profiles) != 2 {
			t.Fatalf("attach: %+v %v", profiles, err)
		}
	})
	t.Run("an application admin without project admin cannot manage profiles", func(t *testing.T) {
		e := newEnv(t)
		app := e.create(t, "app")
		a := e.store.AddCertificateProfile(project, "a")
		_, _, err := e.svc.AttachProfiles(t.Context(), e.actor, project, app.ID(), []uuid.UUID{a})
		assertError(t, err, 403, "You are not allowed to manage-profiles on certificate-application")
		if profiles, _ := e.store.ListProfiles(t.Context(), app.ID()); len(profiles) != 0 {
			t.Fatal("attached")
		}
	})
	t.Run("detaching refuses a profile syncs filter on, and one not attached", func(t *testing.T) {
		e := newEnv(t)
		e.membership.access = &service.ProjectAccess{IsAdmin: true, IsMember: true}
		app := e.create(t, "app")
		a := e.store.AddCertificateProfile(project, "a")
		if _, _, err := e.svc.AttachProfiles(t.Context(), e.actor, project, app.ID(), []uuid.UUID{a}); err != nil {
			t.Fatal(err)
		}
		id := app.ID()
		for _, name := range []string{"zeta", "alpha", "b", "c", "d", "e"} {
			e.store.AddSync(project, &id, name, a.String())
		}
		_, err := e.svc.DetachProfile(t.Context(), e.actor, project, app.ID(), a)
		assertError(t, err, 400, "Cannot detach this certificate profile while 6 certificate syncs select certificates by it (alpha, b, c, d, e, and 1 more). Remove the certificate profile filter from those syncs first.")
		if has, _ := e.store.HasProfile(t.Context(), app.ID(), a); !has {
			t.Fatal("detached")
		}
		other := uuid.New()
		_, err = e.svc.DetachProfile(t.Context(), e.actor, project, app.ID(), other)
		assertError(t, err, 404, "Profile '"+other.String()+"' is not attached to application '"+app.ID().String()+"'.")
	})
	t.Run("detaching a profile no sync filters on", func(t *testing.T) {
		e := newEnv(t)
		e.membership.access = &service.ProjectAccess{IsAdmin: true, IsMember: true}
		app := e.create(t, "app")
		a := e.store.AddCertificateProfile(project, "a")
		_, _, _ = e.svc.AttachProfiles(t.Context(), e.actor, project, app.ID(), []uuid.UUID{a})
		if _, err := e.svc.DetachProfile(t.Context(), e.actor, project, app.ID(), a); err != nil {
			t.Fatal(err)
		}
		if has, _ := e.store.HasProfile(t.Context(), app.ID(), a); has {
			t.Fatal("still attached")
		}
	})
}
