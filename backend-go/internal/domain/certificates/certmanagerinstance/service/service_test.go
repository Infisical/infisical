package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/models"
	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/service"
	certmanagerinstancetest "github.com/infisical/api/internal/domain/certificates/certmanagerinstance/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type permission struct{ denied service.Action }

func (permission) Load(context.Context, *auth.Identity) error { return nil }
func (p permission) Assert(_ context.Context, _ *auth.Identity, action service.Action) error {
	if action == p.denied {
		return errutil.Forbidden("You are not allowed to %s on certificate-manager", action).WithName("PermissionDenied")
	}
	return nil
}

type harness struct {
	svc   *service.Service
	store *certmanagerinstancetest.FakeStore
	actor *auth.Identity
}

func newHarness(t *testing.T, denied service.Action, projectNames ...string) (*harness, []models.Project) {
	t.Helper()
	st := certmanagerinstancetest.NewFakeStore()
	actor := &auth.Identity{ActorID: uuid.New(), OrgID: uuid.New()}
	st.AddOrg(actor.OrgID, nil)
	var projects []models.Project
	for _, name := range projectNames {
		p := models.Project{ID: uuid.NewString(), Name: name, Slug: name, CreatedAt: time.Now()}
		st.AddProject(actor.OrgID, p)
		projects = append(projects, p)
	}
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: st, Permission: permission{denied: denied},
	})
	return &harness{svc: svc, store: st, actor: actor}, projects
}

func requireMessage(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, status, e.Status)
	require.Equal(t, message, e.Message)
}

func TestResolveProject(t *testing.T) {
	t.Run("no projects", func(t *testing.T) {
		h, _ := newHarness(t, "")
		_, err := h.svc.ResolveProject(t.Context(), h.actor, "", "")
		requireMessage(t, err, 400, "Certificate Manager has not been set up for this organization. Contact your administrator.")
	})
	t.Run("only project", func(t *testing.T) {
		h, p := newHarness(t, "", "one")
		got, err := h.svc.ResolveProject(t.Context(), h.actor, "", "")
		require.NoError(t, err)
		require.Equal(t, p[0].ID, got)
	})
	t.Run("several projects use the default or none", func(t *testing.T) {
		h, p := newHarness(t, "", "one", "two")
		got, err := h.svc.ResolveProject(t.Context(), h.actor, "", "")
		require.NoError(t, err)
		require.Empty(t, got)
		h.store.AddOrg(h.actor.OrgID, &p[1].ID)
		got, err = h.svc.ResolveProject(t.Context(), h.actor, "", "")
		require.NoError(t, err)
		require.Equal(t, p[1].ID, got)
	})
	t.Run("explicit project must belong to the org", func(t *testing.T) {
		h, p := newHarness(t, "", "one", "two")
		got, err := h.svc.ResolveProject(t.Context(), h.actor, p[1].ID, p[0].ID)
		require.NoError(t, err)
		require.Equal(t, p[1].ID, got)
		for _, bad := range []string{"not-a-uuid", uuid.NewString()} {
			_, err = h.svc.ResolveProject(t.Context(), h.actor, bad, "")
			requireMessage(t, err, 400, "Invalid Certificate Manager project.")
		}
	})
	t.Run("cookie is used when valid and ignored otherwise", func(t *testing.T) {
		h, p := newHarness(t, "", "one", "two")
		got, err := h.svc.ResolveProject(t.Context(), h.actor, "", p[0].ID)
		require.NoError(t, err)
		require.Equal(t, p[0].ID, got)
		got, err = h.svc.ResolveProject(t.Context(), h.actor, "", uuid.NewString())
		require.NoError(t, err)
		require.Empty(t, got)
	})
}

func TestGetInstanceState(t *testing.T) {
	h, p := newHarness(t, "", "zeta", "alpha")
	state, err := h.svc.GetInstanceState(t.Context(), h.actor)
	require.NoError(t, err)
	require.Equal(t, "alpha", state.Projects()[0].Name)
	require.True(t, state.IsMultiInstance())
	require.Nil(t, state.ActiveProjectID())
	h.store.AddOrg(h.actor.OrgID, &p[0].ID)
	state, err = h.svc.GetInstanceState(t.Context(), h.actor)
	require.NoError(t, err)
	require.Equal(t, p[0].ID, *state.ActiveProjectID())
}

func TestSetActiveProject(t *testing.T) {
	t.Run("sets default and returns previous", func(t *testing.T) {
		h, p := newHarness(t, "", "one", "two")
		change, err := h.svc.SetActiveProject(t.Context(), h.actor, p[1].ID)
		require.NoError(t, err)
		require.Nil(t, change.PreviousActiveProjectID)
		require.Equal(t, "two", change.Project.Name)
		change, err = h.svc.SetActiveProject(t.Context(), h.actor, p[0].ID)
		require.NoError(t, err)
		require.Equal(t, p[1].ID, *change.PreviousActiveProjectID)
	})
	t.Run("rejects a project outside the org and leaves the default", func(t *testing.T) {
		h, _ := newHarness(t, "", "one")
		_, err := h.svc.SetActiveProject(t.Context(), h.actor, uuid.NewString())
		requireMessage(t, err, 400, "The selected project is not a Certificate Manager project in this organization.")
		org, _ := h.store.FindOrg(t.Context(), h.actor.OrgID)
		require.Nil(t, org.DefaultProjectID)
	})
	t.Run("permission denied leaves the default", func(t *testing.T) {
		h, p := newHarness(t, service.ActionManageInstance, "one")
		_, err := h.svc.SetActiveProject(t.Context(), h.actor, p[0].ID)
		requireMessage(t, err, 403, "You are not allowed to manage-instance on certificate-manager")
		org, _ := h.store.FindOrg(t.Context(), h.actor.OrgID)
		require.Nil(t, org.DefaultProjectID)
	})
}

func TestListLegacyInstances(t *testing.T) {
	h, p := newHarness(t, "", "one", "two")
	h.store.SetCounts(p[0].ID, models.ResourceCounts{Certificates: 3, Syncs: 1, Alerts: 2})
	h.store.AddOrg(h.actor.OrgID, &p[0].ID)
	legacy, err := h.svc.ListLegacyInstances(t.Context(), h.actor)
	require.NoError(t, err)
	require.Equal(t, 3, legacy.Counts[p[0].ID].Certificates)
	require.True(t, legacy.Instances.IsActive(p[0].ID))
	require.Zero(t, legacy.Counts[p[1].ID])

	denied, _ := newHarness(t, service.ActionRead, "one")
	_, err = denied.svc.ListLegacyInstances(t.Context(), denied.actor)
	requireMessage(t, err, 403, "You are not allowed to read on certificate-manager")
}
