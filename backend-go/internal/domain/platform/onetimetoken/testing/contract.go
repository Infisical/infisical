package onetimetokentest

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/onetimetoken/models"
	"github.com/infisical/api/internal/domain/platform/onetimetoken/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Fixtures are rows that must exist before the contract runs.
type Fixtures struct {
	UserID      string
	OtherUserID string
	OrgID       string
}

// RunStoreContract checks the behavior every store.Store shares.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()
	expiresAt := time.Now().Add(time.Hour).Truncate(time.Millisecond)
	three, payload, alias := 3, `{"k":"v"}`, "alias-1"

	noOrg := models.Key{Type: models.TokenTypeEmailMFA, UserID: fx.UserID}
	inOrg := models.Key{Type: models.TokenTypeOrgInvitation, UserID: fx.UserID, OrgID: fx.OrgID}
	otherInOrg := models.Key{Type: models.TokenTypeOrgInvitation, UserID: fx.OtherUserID, OrgID: fx.OrgID}

	found, err := s.Find(ctx, noOrg, pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, found)
	require.NoError(t, s.InsertMany(ctx, nil))

	require.NoError(t, s.InsertMany(ctx, []models.NewToken{
		{Key: noOrg, TokenHash: "hash-mfa", ExpiresAt: expiresAt, TriesLeft: &three, AliasID: &alias, Payload: &payload},
		{Key: inOrg, TokenHash: "hash-invite", ExpiresAt: expiresAt},
		{Key: otherInOrg, TokenHash: "hash-other", ExpiresAt: expiresAt},
	}))

	found, err = s.Find(ctx, noOrg, pgtx.Primary)
	require.NoError(t, err)
	rec := found.Record()
	require.NotEmpty(t, rec.ID)
	require.Equal(t, "emailMfa", rec.Type)
	require.Equal(t, "hash-mfa", rec.TokenHash)
	require.Equal(t, 3, *rec.TriesLeft)
	require.WithinDuration(t, expiresAt, rec.ExpiresAt, time.Millisecond)
	require.Equal(t, fx.UserID, *rec.UserID)
	require.Nil(t, rec.OrgID)
	require.Equal(t, alias, *rec.AliasID)
	require.Equal(t, payload, *rec.Payload)

	// A token in an organization is not the user's token without one, nor another type's.
	found, err = s.Find(ctx, inOrg, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, "hash-invite", found.TokenHash())
	require.Equal(t, fx.OrgID, *found.Record().OrgID)
	require.Nil(t, found.Record().TriesLeft)
	found, err = s.Find(ctx, models.Key{Type: models.TokenTypeOrgInvitation, UserID: fx.UserID}, pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, found)

	require.NoError(t, s.DecrementTries(ctx, noOrg))
	found, err = s.Find(ctx, noOrg, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, 2, *found.Record().TriesLeft)

	deleted, err := s.Delete(ctx, noOrg)
	require.NoError(t, err)
	require.Len(t, deleted, 1)
	require.Equal(t, "hash-mfa", deleted[0].TokenHash())
	deleted, err = s.Delete(ctx, noOrg)
	require.NoError(t, err)
	require.Empty(t, deleted)

	// The other user's token survives a delete of this user's.
	require.NoError(t, s.DeleteMany(ctx, nil))
	require.NoError(t, s.DeleteMany(ctx, []models.Key{inOrg}))
	found, err = s.Find(ctx, inOrg, pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, found)
	found, err = s.Find(ctx, otherInOrg, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, "hash-other", found.TokenHash())
}
