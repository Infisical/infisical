package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/incidentcontacts/service"
	incidentcontactstest "github.com/infisical/api/internal/domain/platform/incidentcontacts/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakePermission struct{ refused map[service.Action]bool }

func (p fakePermission) AssertIncidentContacts(_ context.Context, _ *auth.Identity, _ uuid.UUID, action service.Action) error {
	if p.refused[action] {
		return errutil.PermissionDenied(string(action), "incident-contact", nil)
	}
	return nil
}

type fakeLimits struct{ max *int }

func (l fakeLimits) MaxIncidentContactsPerOrg(context.Context, uuid.UUID) (*int, error) {
	return l.max, nil
}

type fixture struct {
	store *incidentcontactstest.FakeStore
	actor *auth.Identity
	orgID uuid.UUID
}

func arrange() *fixture {
	store := incidentcontactstest.NewFakeStore()
	orgID := store.NewOrg()
	return &fixture{store: store, orgID: orgID, actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID, RootOrgID: orgID}}
}

func (f *fixture) service(permission fakePermission, limits fakeLimits) *service.Service {
	return service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{Store: f.store, Permission: permission, Limits: limits})
}

func requireError(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, status, apiErr.Status)
	require.Equal(t, name, apiErr.Name)
	require.Equal(t, message, apiErr.Message)
}

func TestCreate(t *testing.T) {
	ctx := context.Background()

	t.Run("adds a trimmed address and lists it", func(t *testing.T) {
		f := arrange()
		svc := f.service(fakePermission{}, fakeLimits{})

		created, err := svc.Create(ctx, f.actor, f.orgID, " security@example.com ")
		require.NoError(t, err)
		listed, err := svc.List(ctx, f.actor, f.orgID)
		require.NoError(t, err)

		require.Equal(t, "security@example.com", created.Email())
		require.Len(t, listed, 1)
		require.Equal(t, created.ID(), listed[0].ID())
	})

	t.Run("refuses an address the organization already lists and adds nothing", func(t *testing.T) {
		f := arrange()
		svc := f.service(fakePermission{}, fakeLimits{})
		_, err := svc.Create(ctx, f.actor, f.orgID, "security@example.com")
		require.NoError(t, err)

		_, err = svc.Create(ctx, f.actor, f.orgID, "security@example.com")

		requireError(t, err, 400, "Incident contact exist", "Incident contact already exists")
		require.Equal(t, []string{"security@example.com"}, f.store.Emails(f.orgID))
	})

	t.Run("refuses an invalid address and adds nothing", func(t *testing.T) {
		f := arrange()

		_, err := f.service(fakePermission{}, fakeLimits{}).Create(ctx, f.actor, f.orgID, "not-an-email")

		requireError(t, err, 400, "Incident contact email", "Invalid incident contact email")
		require.Empty(t, f.store.Emails(f.orgID))
	})

	t.Run("refuses an actor without the permission before anything else and adds nothing", func(t *testing.T) {
		f := arrange()

		_, err := f.service(fakePermission{refused: map[service.Action]bool{service.ActionCreate: true}}, fakeLimits{}).Create(ctx, f.actor, f.orgID, "not-an-email")

		requireError(t, err, 403, "PermissionDenied", "You are not allowed to create on incident-contact")
		require.Empty(t, f.store.Emails(f.orgID))
	})

	t.Run("refuses past the plan's cap, counting sub-organizations, before the duplicate check", func(t *testing.T) {
		f := arrange()
		limit := 2
		unlimited := f.service(fakePermission{}, fakeLimits{})
		_, err := unlimited.Create(ctx, f.actor, f.orgID, "one@example.com")
		require.NoError(t, err)
		subOrgID := f.store.NewSubOrg(f.orgID)
		subActor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: subOrgID, RootOrgID: f.orgID}
		_, err = unlimited.Create(ctx, subActor, subOrgID, "two@example.com")
		require.NoError(t, err)

		_, err = f.service(fakePermission{}, fakeLimits{max: &limit}).Create(ctx, f.actor, f.orgID, "one@example.com")

		requireError(t, err, 400, "ResourceLimitExceeded", "Your organization and its sub-organizations already have the maximum of 2 incident contacts. Delete contacts you no longer need before adding another.")
		require.Equal(t, []string{"one@example.com"}, f.store.Emails(f.orgID))
	})
}

func TestList(t *testing.T) {
	f := arrange()

	_, err := f.service(fakePermission{refused: map[service.Action]bool{service.ActionRead: true}}, fakeLimits{}).List(context.Background(), f.actor, f.orgID)

	requireError(t, err, 403, "PermissionDenied", "You are not allowed to read on incident-contact")
}

func TestDelete(t *testing.T) {
	ctx := context.Background()

	t.Run("removes the contact and returns it", func(t *testing.T) {
		f := arrange()
		svc := f.service(fakePermission{}, fakeLimits{})
		created, err := svc.Create(ctx, f.actor, f.orgID, "security@example.com")
		require.NoError(t, err)

		deleted, err := svc.Delete(ctx, f.actor, f.orgID, created.ID().String())

		require.NoError(t, err)
		require.Equal(t, created.ID(), deleted.ID())
		require.Empty(t, f.store.Emails(f.orgID))
	})

	t.Run("refuses an id the organization does not have, another organization's included", func(t *testing.T) {
		f := arrange()
		svc := f.service(fakePermission{}, fakeLimits{})
		otherOrgID := f.store.NewOrg()
		other, err := svc.Create(ctx, &auth.Identity{OrgID: otherOrgID, RootOrgID: otherOrgID}, otherOrgID, "other@example.com")
		require.NoError(t, err)

		_, err = svc.Delete(ctx, f.actor, f.orgID, other.ID().String())
		requireError(t, err, 404, "NotFound", "Incident contact with ID '"+other.ID().String()+"' not found")
		_, err = svc.Delete(ctx, f.actor, f.orgID, "nope")
		requireError(t, err, 404, "NotFound", "Incident contact with ID 'nope' not found")

		require.Equal(t, []string{"other@example.com"}, f.store.Emails(otherOrgID))
	})

	t.Run("refuses an actor without the permission and keeps the contact", func(t *testing.T) {
		f := arrange()
		created, err := f.service(fakePermission{}, fakeLimits{}).Create(ctx, f.actor, f.orgID, "security@example.com")
		require.NoError(t, err)

		_, err = f.service(fakePermission{refused: map[service.Action]bool{service.ActionDelete: true}}, fakeLimits{}).Delete(ctx, f.actor, f.orgID, created.ID().String())

		requireError(t, err, 403, "PermissionDenied", "You are not allowed to delete on incident-contact")
		require.Equal(t, []string{"security@example.com"}, f.store.Emails(f.orgID))
	})
}
