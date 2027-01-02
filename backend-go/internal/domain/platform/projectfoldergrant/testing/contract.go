package projectfoldergranttest

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/models"
	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/store"
)

type Fixtures struct {
	Source, Target     string
	Folder             uuid.UUID
	Outgoing, Incoming models.Listing
	Query              store.UsageQuery
	Usage              models.Usage
}

func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()
	got, err := s.Find(ctx, uuid.New())
	require.NoError(t, err)
	require.Nil(t, got)
	g, err := models.New(fx.Source, fx.Folder, fx.Target)
	require.NoError(t, err)
	exists, err := s.Exists(ctx, g)
	require.NoError(t, err)
	require.False(t, exists)
	created, err := s.Create(ctx, g)
	require.NoError(t, err)
	record := created.Record()
	require.NotEqual(t, uuid.Nil, record.ID)
	require.Equal(t, fx.Source, record.SourceProjectID)
	require.Equal(t, fx.Target, record.TargetProjectID)
	require.Equal(t, fx.Folder, record.SourceFolderID)
	require.False(t, record.CreatedAt.IsZero())
	require.Equal(t, record.CreatedAt, record.UpdatedAt)
	got, err = s.Find(ctx, record.ID)
	require.NoError(t, err)
	require.Equal(t, record, got.Record())
	exists, err = s.Exists(ctx, g)
	require.NoError(t, err)
	require.True(t, exists)
	_, err = s.Create(ctx, g)
	require.Error(t, err)
	outgoing, err := s.ListOutgoing(ctx, fx.Source)
	require.NoError(t, err)
	require.Len(t, outgoing, 1)
	incoming, err := s.ListIncoming(ctx, fx.Target)
	require.NoError(t, err)
	require.Len(t, incoming, 1)
	fx.Outgoing.Grant, fx.Incoming.Grant = created, created
	require.Equal(t, fx.Outgoing, outgoing[0])
	require.Equal(t, fx.Incoming, incoming[0])
	usage, err := s.CountUsage(ctx, fx.Query)
	require.NoError(t, err)
	require.Equal(t, fx.Usage, usage)
	usage, err = s.CountUsage(ctx, store.UsageQuery{SourceEnvironmentID: uuid.New()})
	require.NoError(t, err)
	require.Empty(t, usage)
	deleted, err := s.Delete(ctx, record.ID)
	require.NoError(t, err)
	require.Equal(t, record, deleted.Record())
	deleted, err = s.Delete(ctx, record.ID)
	require.NoError(t, err)
	require.Nil(t, deleted)
	outgoing, err = s.ListOutgoing(ctx, fx.Source)
	require.NoError(t, err)
	require.Empty(t, outgoing)
}
