package service_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/service"
	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/store"
	mappingtest "github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakePermission struct {
	actions    map[service.Action]bool
	ungranted  map[string]bool
	checked    []service.BoundaryCheck
	duringBond func()
}

func (p *fakePermission) AssertScim(_ context.Context, _ *auth.Identity, action service.Action) error {
	if !p.actions[action] {
		return errutil.Forbidden("You are not allowed to %s on scim", action).WithName("PermissionDenied")
	}
	return nil
}

func (p *fakePermission) AssertGrantBounds(_ context.Context, _ *auth.Identity, checks []service.BoundaryCheck) error {
	p.checked = checks
	if p.duringBond != nil {
		p.duringBond()
	}
	for _, check := range checks {
		if p.ungranted[check.RoleSlug] {
			return errutil.PermissionBoundary("%s", check.Message)
		}
	}
	return nil
}

type fakeLicense struct{ rbac bool }

func (l *fakeLicense) HasRBAC(context.Context, uuid.UUID) (bool, error) { return l.rbac, nil }

type fakeRoles struct{ roles []service.CustomRole }

func (r *fakeRoles) ListCustomRoles(context.Context, uuid.UUID) ([]service.CustomRole, error) {
	return r.roles, nil
}

type fixture struct {
	svc        *service.Service
	store      *mappingtest.FakeStore
	permission *fakePermission
	license    *fakeLicense
	roles      *fakeRoles
	actor      *auth.Identity
}

func setup(t *testing.T) *fixture {
	t.Helper()
	fake := mappingtest.NewFakeStore()
	f := &fixture{
		store:      fake,
		permission: &fakePermission{actions: map[service.Action]bool{service.ActionRead: true, service.ActionEdit: true}, ungranted: map[string]bool{}},
		license:    &fakeLicense{rbac: true},
		roles:      &fakeRoles{},
	}
	orgID := uuid.New()
	f.actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID, RootOrgID: orgID}
	f.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: fake, Runner: pgtx.NewInMemoryRunner[store.Store](fake, fake.Snapshot),
		Permission: f.permission, License: f.license, Roles: f.roles,
	})
	return f
}

func (f *fixture) replace(t *testing.T, requested ...service.Request) []models.Row {
	t.Helper()
	rows, err := f.svc.Replace(t.Context(), f.actor, requested)
	if err != nil {
		t.Fatal(err)
	}
	return rows
}

func (f *fixture) stored(t *testing.T) map[string]models.Mapping {
	t.Helper()
	found, err := f.store.FindByOrgID(t.Context(), f.actor.OrgID, pgtx.Primary)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]models.Mapping{}
	for _, m := range found.Mappings() {
		out[m.GroupName] = m
	}
	return out
}

func assertRefused(t *testing.T, err error, status int, message string) {
	t.Helper()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != status || (message != "" && appErr.Message != message) {
		t.Fatalf("got %v, want %d %q", err, status, message)
	}
}

func TestList(t *testing.T) {
	f := setup(t)
	f.replace(t, service.Request{GroupName: "eng", RoleSlug: "member"})
	rows, err := f.svc.List(t.Context(), f.actor)
	if err != nil || len(rows) != 1 || rows[0].GroupName != "eng" || rows[0].Role != "member" || rows[0].RoleID != nil {
		t.Fatalf("got %+v %v", rows, err)
	}

	f.permission.actions = map[service.Action]bool{}
	_, err = f.svc.List(t.Context(), f.actor)
	assertRefused(t, err, http.StatusForbidden, "")
}

func TestReplace(t *testing.T) {
	t.Run("maps groups to built-in and custom roles and returns what it saved", func(t *testing.T) {
		f := setup(t)
		custom := service.CustomRole{ID: uuid.New(), Slug: "auditor"}
		f.roles.roles = []service.CustomRole{custom}
		rows := f.replace(t, service.Request{GroupName: "eng", RoleSlug: "member"}, service.Request{GroupName: "audit", RoleSlug: "auditor"})
		if len(rows) != 2 {
			t.Fatalf("got %+v", rows)
		}
		stored := f.stored(t)
		if stored["eng"].Role != "member" || stored["audit"].Role != models.RoleCustom || *stored["audit"].RoleID != custom.ID {
			t.Fatalf("got %+v", stored)
		}
		mapped, err := f.svc.IsRoleMapped(t.Context(), f.actor.OrgID, custom.ID)
		if err != nil || !mapped {
			t.Fatalf("IsRoleMapped = %v %v", mapped, err)
		}
	})

	t.Run("checks the boundary for roles granted and taken away, but not for No Access", func(t *testing.T) {
		f := setup(t)
		f.replace(t, service.Request{GroupName: "eng", RoleSlug: "admin"}, service.Request{GroupName: "guests", RoleSlug: "no-access"})
		f.replace(t, service.Request{GroupName: "eng", RoleSlug: "no-access"}, service.Request{GroupName: "ops", RoleSlug: "member"})
		want := []service.BoundaryCheck{
			{RoleSlug: "admin", Message: "Failed to change the role mapping for group 'eng', which maps to role 'admin'"},
			{RoleSlug: "member", Message: "Failed to map group 'ops' to role 'member'"},
		}
		if len(f.permission.checked) != len(want) || f.permission.checked[0] != want[0] || f.permission.checked[1] != want[1] {
			t.Fatalf("got %+v", f.permission.checked)
		}
	})

	rejections := []struct {
		name      string
		arrange   func(*fixture)
		requested []service.Request
		status    int
		message   string
	}{
		{
			name:      "refuses an actor without scim:edit",
			arrange:   func(f *fixture) { f.permission.actions = map[service.Action]bool{service.ActionRead: true} },
			requested: []service.Request{{GroupName: "ops", RoleSlug: "member"}}, status: http.StatusForbidden,
		},
		{
			name:      "reports a group mapped twice ahead of a missing role",
			requested: []service.Request{{GroupName: "ops", RoleSlug: "ghost"}, {GroupName: "ops", RoleSlug: "member"}},
			status:    http.StatusBadRequest,
			message:   "Group 'ops' is mapped more than once. Map each group to a single organization role.",
		},
		{
			name:      "refuses a custom role on a plan without RBAC",
			arrange:   func(f *fixture) { f.license.rbac = false },
			requested: []service.Request{{GroupName: "ops", RoleSlug: "auditor"}}, status: http.StatusBadRequest,
			message: "Failed to set group organization role mapping due to plan RBAC restriction. Upgrade plan to set custom role mapping.",
		},
		{
			name:      "reports a custom role that does not exist",
			requested: []service.Request{{GroupName: "ops", RoleSlug: "ghost"}}, status: http.StatusNotFound,
			message: "Custom role ghost not found.",
		},
		{
			name:      "refuses granting a role beyond the actor's privileges",
			arrange:   func(f *fixture) { f.permission.ungranted["admin"] = true },
			requested: []service.Request{{GroupName: "eng", RoleSlug: "member"}, {GroupName: "ops", RoleSlug: "admin"}},
			status:    http.StatusForbidden, message: "Failed to map group 'ops' to role 'admin'",
		},
		{
			name: "refuses with a conflict when the mappings changed while saving",
			arrange: func(f *fixture) {
				f.permission.duringBond = func() {
					current, _ := f.store.FindByOrgID(context.Background(), f.actor.OrgID, pgtx.Primary)
					next, _ := models.New(f.actor.OrgID, []models.Mapping{{GroupName: "eng", Role: "admin"}}, current.Rows()[0].CreatedAt)
					_, _ = f.store.Replace(context.Background(), current, next)
					f.permission.duringBond = nil
				}
			},
			requested: []service.Request{{GroupName: "ops", RoleSlug: "member"}}, status: http.StatusConflict,
			message: "The group to organization role mappings were changed by another user while you were saving. Reload the mappings and try again.",
		},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			f := setup(t)
			f.replace(t, service.Request{GroupName: "eng", RoleSlug: "member"})
			if tc.arrange != nil {
				tc.arrange(f)
			}
			_, err := f.svc.Replace(t.Context(), f.actor, tc.requested)
			assertRefused(t, err, tc.status, tc.message)
			stored := f.stored(t)
			if _, ok := stored["ops"]; ok || len(stored) != 1 {
				t.Fatalf("mappings changed: %+v", stored)
			}
		})
	}
}
