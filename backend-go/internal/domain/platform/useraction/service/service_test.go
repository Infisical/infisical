package service_test

import (
	"context"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/useraction/service"
	useractiontest "github.com/infisical/api/internal/domain/platform/useraction/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newService() (*service.Service, *useractiontest.FakeStore) {
	fake := useractiontest.NewFakeStore()
	stores := service.Stores{Actions: fake}
	return service.New(&service.Deps{
		Store: fake,
		Tx:    pgtx.NewInMemoryRunner(stores, func() func() { return func() {} }),
	}), fake
}

func TestRecordAction(t *testing.T) {
	ctx := context.Background()
	svc, fake := newService()

	first, err := svc.RecordAction(ctx, "user-1", "first_time_secrets_pushed")
	require.NoError(t, err)
	again, err := svc.RecordAction(ctx, "user-1", "first_time_secrets_pushed")
	require.NoError(t, err)
	require.Equal(t, first.ID, again.ID)
	require.Equal(t, 1, fake.Count())

	found, err := svc.FindAction(ctx, "user-1", "first_time_secrets_pushed")
	require.NoError(t, err)
	require.Equal(t, first.ID, found.ID)
	missing, err := svc.FindAction(ctx, "user-2", "first_time_secrets_pushed")
	require.NoError(t, err)
	require.Nil(t, missing)
}

func TestRecordAction_RefusesANameTheColumnCannotHold(t *testing.T) {
	ctx := context.Background()
	svc, fake := newService()

	_, err := svc.RecordAction(ctx, "user-1", strings.Repeat("a", 256))
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, 400, apiErr.Status)
	require.Equal(t, "Action must be at most 255 characters", apiErr.Message)
	require.Equal(t, 0, fake.Count())

	_, err = svc.RecordAction(ctx, "user-1", strings.Repeat("a", 255))
	require.NoError(t, err)
}
