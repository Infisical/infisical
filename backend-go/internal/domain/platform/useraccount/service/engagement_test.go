package service_test

import (
	"context"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/useraccount/service"
	useraccounttest "github.com/infisical/api/internal/domain/platform/useraccount/testing"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeOrgNames map[string]string

func (f fakeOrgNames) FindOrgName(_ context.Context, orgID string) (string, bool, error) {
	name, ok := f[orgID]
	return name, ok, nil
}

type fakeSupportDesk struct {
	configured bool
	wishes     []service.Wish
}

func (f *fakeSupportDesk) IsConfigured() bool { return f.configured }

func (f *fakeSupportDesk) FileWish(_ context.Context, wish service.Wish) error {
	f.wishes = append(f.wishes, wish)
	return nil
}

func TestFileWish(t *testing.T) {
	ctx := context.Background()
	orgID := uuid.NewString()
	newService := func(desk *fakeSupportDesk) (*service.Service, string) {
		fake := useraccounttest.NewFakeStore()
		userID := uuid.NewString()
		fake.Seed(useraccounttest.ContractUser(userID))
		return service.New(ctx, slog.New(slog.DiscardHandler), &service.Deps{
			Store: fake, Orgs: fakeOrgNames{orgID: "Acme"}, SupportDesk: desk,
		}), userID
	}

	t.Run("files the wish under the user and organization", func(t *testing.T) {
		desk := &fakeSupportDesk{configured: true}
		svc, userID := newService(desk)
		require.NoError(t, svc.FileWish(ctx, userID, orgID, "<p>dark mode</p>"))
		require.Len(t, desk.wishes, 1)
		wish := desk.wishes[0]
		require.Contains(t, wish.Title, "New Wish From: ")
		require.Contains(t, wish.RequesterName, "(Acme)")
		require.Equal(t, "<p>dark mode</p>", wish.BodyHTML)
		require.NotEmpty(t, wish.RequesterEmail)
	})

	t.Run("an unknown organization is not found and nothing is filed", func(t *testing.T) {
		desk := &fakeSupportDesk{configured: true}
		svc, userID := newService(desk)
		err := svc.FileWish(ctx, userID, uuid.NewString(), "x")
		var appErr *errutil.Error
		require.ErrorAs(t, err, &appErr)
		require.Equal(t, http.StatusNotFound, appErr.Status)
		require.Empty(t, desk.wishes)
	})

	t.Run("an unknown user is not found", func(t *testing.T) {
		desk := &fakeSupportDesk{configured: true}
		svc, _ := newService(desk)
		missing := uuid.NewString()
		err := svc.FileWish(ctx, missing, orgID, "x")
		require.ErrorContains(t, err, "User with ID '"+missing+"' not found")
		require.Empty(t, desk.wishes)
	})

	t.Run("an instance without Pylon refuses", func(t *testing.T) {
		desk := &fakeSupportDesk{}
		svc, userID := newService(desk)
		err := svc.FileWish(ctx, userID, orgID, "x")
		require.ErrorContains(t, err, "Pylon is not configured.")
		require.Empty(t, desk.wishes)
	})
}
