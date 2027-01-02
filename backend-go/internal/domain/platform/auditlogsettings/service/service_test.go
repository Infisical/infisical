package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogsettings/models"
	"github.com/infisical/api/internal/domain/platform/auditlogsettings/service"
	"github.com/infisical/api/internal/domain/platform/auditlogsettings/store"
	auditlogsettingstest "github.com/infisical/api/internal/domain/platform/auditlogsettings/testing"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Written from the TS settings service source; no TS test file was ported line by line.

type fakePermission struct{ err error }

func (f *fakePermission) AssertOrg(context.Context, *auth.Identity, service.Action) error {
	return f.err
}

func (f *fakePermission) AssertProject(context.Context, *auth.Identity, string, service.Action) error {
	return f.err
}

type fakePlan struct{ included bool }

func (f *fakePlan) IncludesAuditLogs(context.Context, string) (bool, error) { return f.included, nil }

type env struct {
	svc        *service.Service
	store      *auditlogsettingstest.FakeStore
	permission *fakePermission
	plan       *fakePlan
	actor      *auth.Identity
	projectID  string
}

func newEnv(usesNewPrivilegeSystem bool) *env {
	fake := auditlogsettingstest.NewFakeStore()
	e := &env{
		store: fake, permission: &fakePermission{}, plan: &fakePlan{included: true},
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}, projectID: uuid.NewString(),
	}
	fake.AddOrganization(e.actor.OrgID.String(), store.Organization{UsesNewPrivilegeSystem: usesNewPrivilegeSystem})
	fake.AddProject(e.projectID, store.Project{OrgID: e.actor.OrgID.String(), Name: "payments"})
	e.svc = service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: fake, Runner: pgtx.NewInMemoryRunner[store.Store](fake, fake.Snapshot),
		Cache: keystore.NewMemoryKeyStore(), Permission: e.permission, Plan: e.plan,
	})
	return e
}

func settings(authentication, authorization bool) []models.ClassSetting {
	return []models.ClassSetting{
		{EventClass: auditlog.EventClassAuthentication, IsEnabled: authentication},
		{EventClass: auditlog.EventClassAuthorization, IsEnabled: authorization},
	}
}

func (e *env) saved(t *testing.T, scope models.Scope) map[auditlog.EventClass]bool {
	t.Helper()
	overrides, err := e.store.FindOverrides(context.Background(), scope)
	require.NoError(t, err)
	return overrides.Saved()
}

func TestService_OrgSettingsDefaultsThenUpdate(t *testing.T) {
	e := newEnv(true)
	ctx := context.Background()

	view, err := e.svc.OrgSettings(ctx, e.actor)
	require.NoError(t, err)
	require.True(t, view.UsesNewPrivilegeSystem)
	require.Equal(t, []models.ClassSetting{
		{EventClass: auditlog.EventClassManagement, IsEnabled: true}, {EventClass: auditlog.EventClassDataAccess, IsEnabled: true},
		{EventClass: auditlog.EventClassAuthentication, IsEnabled: true}, {EventClass: auditlog.EventClassAuthorization, IsEnabled: false},
	}, view.EventClasses)

	view, err = e.svc.UpdateOrgSettings(ctx, e.actor, settings(false, true))
	require.NoError(t, err)
	require.Equal(t, models.ClassSetting{EventClass: auditlog.EventClassAuthentication, IsEnabled: false}, view.EventClasses[2])
	require.Equal(t, models.ClassSetting{EventClass: auditlog.EventClassAuthorization, IsEnabled: true}, view.EventClasses[3])
	require.Equal(t, map[auditlog.EventClass]bool{auditlog.EventClassAuthentication: false, auditlog.EventClassAuthorization: true},
		e.saved(t, models.Scope{OrgID: e.actor.OrgID.String()}))
	require.Empty(t, e.saved(t, models.Scope{OrgID: e.actor.OrgID.String(), ProjectID: e.projectID}))
}

func TestService_ProjectSettingsAreSeparateFromTheOrganizations(t *testing.T) {
	e := newEnv(true)
	ctx := context.Background()

	_, err := e.svc.UpdateProjectSettings(ctx, e.actor, e.projectID, settings(false, false))
	require.NoError(t, err)

	view, err := e.svc.ProjectSettings(ctx, e.actor, e.projectID)
	require.NoError(t, err)
	require.Equal(t, models.ClassSetting{EventClass: auditlog.EventClassAuthentication, IsEnabled: false}, view.EventClasses[2])
	require.Empty(t, e.saved(t, models.Scope{OrgID: e.actor.OrgID.String()}))
}

func TestService_RefusalsLeaveTheSettingsUnchanged(t *testing.T) {
	forbidden := errutil.Forbidden("You do not have permission to edit audit logs")
	for name, tc := range map[string]struct {
		usesNew  bool
		arrange  func(e *env)
		settings []models.ClassSetting
		message  string
	}{
		"without permission": {usesNew: true, arrange: func(e *env) { e.permission.err = forbidden }, settings: settings(false, true), message: forbidden.Error()},
		"on a plan without audit logs": {
			usesNew: true, arrange: func(e *env) { e.plan.included = false }, settings: settings(false, true),
			message: "Audit log settings can only be changed on a plan that includes audit logs. Upgrade your plan to continue.",
		},
		"authorization on the legacy privilege system": {
			usesNew: false, arrange: func(*env) {}, settings: settings(true, true),
			message: "Permission denials are only recorded for organizations on the new privilege system. Upgrade the privilege system under Access Control before turning on the authorization class.",
		},
		"a missing class": {
			usesNew: true, arrange: func(*env) {}, settings: settings(true, true)[:1],
			message: "Every event class except management and data-access must be included. Missing: authorization",
		},
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(tc.usesNew)
			ctx := context.Background()
			_, err := e.svc.UpdateOrgSettings(ctx, e.actor, settings(false, false))
			require.NoError(t, err)
			before := e.saved(t, models.Scope{OrgID: e.actor.OrgID.String()})
			tc.arrange(e)

			_, err = e.svc.UpdateOrgSettings(ctx, e.actor, tc.settings)
			require.EqualError(t, err, tc.message)
			_, err = e.svc.UpdateProjectSettings(ctx, e.actor, e.projectID, tc.settings)
			require.EqualError(t, err, tc.message)

			require.Equal(t, before, e.saved(t, models.Scope{OrgID: e.actor.OrgID.String()}))
			require.Empty(t, e.saved(t, models.Scope{OrgID: e.actor.OrgID.String(), ProjectID: e.projectID}))
		})
	}
}

func TestService_AnUnknownProjectIsNotFoundAfterThePermissionCheck(t *testing.T) {
	e := newEnv(true)
	ctx := context.Background()
	unknown := uuid.NewString()

	_, err := e.svc.ProjectSettings(ctx, e.actor, unknown)
	require.EqualError(t, err, "Project with ID '"+unknown+"' not found")
	_, err = e.svc.UpdateProjectSettings(ctx, e.actor, unknown, settings(true, false))
	require.EqualError(t, err, "Project with ID '"+unknown+"' not found")
	require.Empty(t, e.saved(t, models.Scope{OrgID: e.actor.OrgID.String(), ProjectID: unknown}))

	e.permission.err = errutil.Forbidden("no access")
	_, err = e.svc.ProjectSettings(ctx, e.actor, unknown)
	require.EqualError(t, err, "no access")
}
