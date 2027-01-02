package service_test

import (
	"context"
	"errors"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectkey/service"
	projectkeytest "github.com/infisical/api/internal/domain/platform/projectkey/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type dependencies struct {
	permissionErr, membershipErr error
	found                        bool
	calls                        []string
}

func (d *dependencies) AssertProjectAccess(context.Context, *auth.Identity, string) error {
	d.calls = append(d.calls, "access")
	return d.permissionErr
}
func (d *dependencies) AssertMemberEdit(context.Context, *auth.Identity, string) error {
	d.calls = append(d.calls, "edit")
	return d.permissionErr
}
func (d *dependencies) HasDirectUser(context.Context, string, string) (bool, error) {
	d.calls = append(d.calls, "membership")
	return d.found, d.membershipErr
}

func TestUpload(t *testing.T) {
	ctx := t.Context()
	db := projectkeytest.NewFakeStore()
	deps := &dependencies{found: true}
	svc := service.New(ctx, slog.Default(), &service.Deps{Permission: deps, Memberships: deps, Store: db})
	sender, receiver := &auth.Identity{ActorID: uuid.New()}, &auth.Identity{ActorID: uuid.New()}
	in := service.UploadInput{ProjectID: "project", ReceiverID: receiver.ActorID.String(), EncryptedKey: "first", Nonce: "nonce"}
	require.NoError(t, svc.Upload(ctx, sender, in))
	require.Equal(t, []string{"edit", "membership"}, deps.calls)
	got, err := svc.GetLatest(ctx, receiver, in.ProjectID)
	require.NoError(t, err)
	require.NotNil(t, got)
	require.Equal(t, []string{"edit", "membership", "access"}, deps.calls)
	require.Equal(t, &sender.ActorID, got.Record().SenderID)
	require.Equal(t, "first", got.Record().EncryptedKey)

	in.EncryptedKey = "rejected"
	deps.permissionErr = errutil.Forbidden("denied")
	deps.calls = nil
	require.ErrorIs(t, svc.Upload(ctx, sender, in), deps.permissionErr)
	require.Equal(t, []string{"edit"}, deps.calls)
	_, err = svc.GetLatest(ctx, receiver, in.ProjectID)
	require.ErrorIs(t, err, deps.permissionErr)

	deps.permissionErr = nil
	deps.membershipErr = errors.New("membership read failed")
	require.ErrorIs(t, svc.Upload(ctx, sender, in), deps.membershipErr)
	deps.membershipErr = nil
	deps.found = false
	var refusal *errutil.Error
	require.ErrorAs(t, svc.Upload(ctx, sender, in), &refusal)
	require.Equal(t, 400, refusal.Status)
	require.Equal(t, "Upload project keys", refusal.Name)
	still, err := svc.GetLatest(ctx, receiver, in.ProjectID)
	require.NoError(t, err)
	require.Equal(t, got.Record(), still.Record())

	absent, err := svc.GetLatest(ctx, sender, in.ProjectID)
	require.NoError(t, err)
	require.Nil(t, absent)
}
