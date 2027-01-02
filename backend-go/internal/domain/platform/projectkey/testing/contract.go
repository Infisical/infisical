package projectkeytest

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectkey/models"
	"github.com/infisical/api/internal/domain/platform/projectkey/store"
)

type Fixtures struct {
	Project func(t *testing.T) (string, uuid.UUID)
	User    func(t *testing.T, publicKey string) uuid.UUID
}

func RunStoreContract(t *testing.T, db store.Store, fixtures Fixtures) {
	t.Helper()
	ctx := t.Context()
	project, org := fixtures.Project(t)
	otherProject, _ := fixtures.Project(t)
	receiver := fixtures.User(t, "")
	otherReceiver := fixtures.User(t, "")
	sender := fixtures.User(t, "public")
	senderWithoutKey := fixtures.User(t, "")

	find := func(projectID string, receiverID uuid.UUID) *models.Key {
		k, err := db.FindLatest(ctx, projectID, receiverID)
		require.NoError(t, err)
		return k
	}
	create := func(projectID string, receiverID, senderID uuid.UUID, encrypted string) {
		k, err := models.New(projectID, receiverID.String(), senderID, encrypted, "nonce")
		require.NoError(t, err)
		require.NoError(t, db.Create(ctx, k))
	}

	require.Nil(t, find(project, receiver))
	create(project, receiver, senderWithoutKey, "first")
	first := find(project, receiver)
	require.NotNil(t, first)
	require.Empty(t, first.Record().SenderPublicKey)
	create(project, receiver, sender, "latest")
	latest := find(project, receiver)
	require.NotNil(t, latest)
	rec := latest.Record()
	require.NotEqual(t, first.Record().ID, rec.ID)
	require.Equal(t, "latest", rec.EncryptedKey)
	require.Equal(t, "nonce", rec.Nonce)
	require.Equal(t, "public", rec.SenderPublicKey)
	require.Equal(t, &sender, rec.SenderID)
	require.NotEmpty(t, rec.CreatedAt)
	require.NotEmpty(t, rec.UpdatedAt)

	create(project, otherReceiver, sender, "other receiver")
	create(otherProject, receiver, sender, "other organization")
	require.NoError(t, db.DeleteForReceiversInOrgs(ctx, []uuid.UUID{receiver}, nil))
	require.NoError(t, db.DeleteForReceiversInOrgs(ctx, nil, []uuid.UUID{org}))
	require.NotNil(t, find(project, receiver))
	require.NoError(t, db.DeleteForReceiversInOrgs(ctx, []uuid.UUID{receiver}, []uuid.UUID{org}))
	require.Nil(t, find(project, receiver))
	require.NotNil(t, find(project, otherReceiver))
	require.NotNil(t, find(otherProject, receiver))
}
