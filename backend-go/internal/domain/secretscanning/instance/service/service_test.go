package service_test

import (
	"context"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/instance/models"
	"github.com/infisical/api/internal/domain/secretscanning/instance/service"
	instancetest "github.com/infisical/api/internal/domain/secretscanning/instance/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type orgAccess struct{ err error }

func (o orgAccess) AssertOrgAccess(context.Context, *auth.Identity) error { return o.err }

func newService(t *testing.T, access error) (*service.Service, *instancetest.FakeStore, *auth.Identity) {
	t.Helper()
	store := instancetest.NewFakeStore()
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store:     store,
		Tx:        pgtx.NewInMemoryRunner(service.Stores{Projects: store}, store.Snapshot),
		OrgAccess: orgAccess{access},
	})
	return svc, store, &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
}

func TestResolveCreatesTheProjectOnceWithOrgAdmins(t *testing.T) {
	svc, store, actor := newService(t, nil)
	org := actor.OrgID.String()
	admins := []models.AdminActor{{Kind: models.ActorUser, ID: uuid.NewString()}, {Kind: models.ActorGroup, ID: uuid.NewString()}}
	store.Admins[org] = admins

	first, err := svc.ResolveActiveProjectID(t.Context(), actor)
	if err != nil {
		t.Fatal(err)
	}
	second, err := svc.ResolveActiveProjectID(t.Context(), actor)
	if err != nil || second != first {
		t.Fatalf("second resolve = %q %v, want %q", second, err, first)
	}
	projects, _ := store.ListProjects(t.Context(), org)
	if len(projects) != 1 || projects[0].Name != models.ProjectName {
		t.Fatalf("projects = %+v", projects)
	}
	if got := store.ProjectAdmins[first]; len(got) != 2 {
		t.Fatalf("project admins = %+v, want %+v", got, admins)
	}
}

func TestOrgAccessDeniedCreatesNothing(t *testing.T) {
	denied := errutil.Forbidden("denied")
	svc, store, actor := newService(t, denied)
	if _, err := svc.ResolveActiveProjectID(t.Context(), actor); !errors.Is(err, denied) {
		t.Fatalf("err = %v", err)
	}
	if _, err := svc.InstanceState(t.Context(), actor); !errors.Is(err, denied) {
		t.Fatalf("err = %v", err)
	}
	if projects, _ := store.ListProjects(t.Context(), actor.OrgID.String()); len(projects) != 0 {
		t.Fatalf("projects = %+v", projects)
	}
}

func TestInstanceStateListsNewestFirst(t *testing.T) {
	svc, store, actor := newService(t, nil)
	org := actor.OrgID.String()

	empty, err := svc.InstanceState(t.Context(), actor)
	if err != nil || empty.ActiveProjectID != nil || len(empty.Projects) != 0 || empty.IsMultiInstance() {
		t.Fatalf("empty state = %+v %v", empty, err)
	}

	older := store.AddProject(org, time.Now().Add(-time.Hour))
	newer := store.AddProject(org, time.Now())
	store.AddProject(uuid.NewString(), time.Now())
	state, err := svc.InstanceState(t.Context(), actor)
	if err != nil || *state.ActiveProjectID != newer.ID || len(state.Projects) != 2 || state.Projects[1].ID != older.ID || !state.IsMultiInstance() {
		t.Fatalf("state = %+v %v", state, err)
	}
}

func TestRequestProjectID(t *testing.T) {
	svc, store, actor := newService(t, nil)
	org := actor.OrgID.String()

	if _, err := svc.RequestProjectID(t.Context(), actor, "", ""); !isStatus(err, 400) {
		t.Fatalf("no project: err = %v, want 400", err)
	}
	if projects, _ := store.ListProjects(t.Context(), org); len(projects) != 0 {
		t.Fatal("RequestProjectID must never create a project")
	}

	older := store.AddProject(org, time.Now().Add(-time.Hour))
	newer := store.AddProject(org, time.Now())
	other := store.AddProject(uuid.NewString(), time.Now())

	cases := []struct {
		name, explicit, cookie, want string
		status                       int
	}{
		{name: "falls back to the newest project", want: newer.ID},
		{name: "explicit project of the org", explicit: " " + older.ID + " ", want: older.ID},
		{name: "explicit project of another org", explicit: other.ID, status: 404},
		{name: "explicit unknown project", explicit: "nope", status: 404},
		{name: "cookie project", cookie: older.ID, want: older.ID},
		{name: "stale cookie is ignored", cookie: other.ID, want: newer.ID},
		{name: "malformed cookie is ignored", cookie: "not-a-uuid", want: newer.ID},
		{name: "explicit wins over cookie", explicit: newer.ID, cookie: older.ID, want: newer.ID},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := svc.RequestProjectID(t.Context(), actor, tc.explicit, tc.cookie)
			if tc.status != 0 {
				if !isStatus(err, tc.status) {
					t.Fatalf("err = %v, want %d", err, tc.status)
				}
				return
			}
			if err != nil || got != tc.want {
				t.Fatalf("got %q %v, want %q", got, err, tc.want)
			}
		})
	}
}

func isStatus(err error, status int) bool {
	var e *errutil.Error
	return errors.As(err, &e) && e.Status == status
}
