package usersessiontest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/usersession/models"
	"github.com/infisical/api/internal/domain/platform/usersession/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RunStoreContract checks the behavior every store.Store shares. userID and otherUserID must be
// existing users with no sessions.
func RunStoreContract(t *testing.T, s store.Store, userID, otherUserID string) {
	ctx := context.Background()
	laptop := models.Device{UserID: userID, IP: "10.0.0.1", UserAgent: "laptop-" + uuid.NewString()}
	phone := models.Device{UserID: userID, IP: "10.0.0.2", UserAgent: "phone-" + uuid.NewString()}

	missing, err := s.FindByDevice(ctx, laptop)
	require.NoError(t, err)
	require.Nil(t, missing)

	session, err := s.Insert(ctx, laptop)
	require.NoError(t, err)
	require.Equal(t, 1, session.AccessVersion())
	require.Equal(t, 1, session.RefreshVersion())
	require.Equal(t, userID, session.UserID())
	require.Equal(t, laptop.UserAgent, *session.Record().UserAgent)
	require.False(t, session.LastUsed().IsZero())
	key := models.Key{ID: session.ID(), UserID: userID}

	t.Run("finds a session only for its own user", func(t *testing.T) {
		found, err := s.FindByID(ctx, key, pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, session.ID(), found.ID())

		other, err := s.FindByID(ctx, models.Key{ID: session.ID(), UserID: otherUserID}, pgtx.Primary)
		require.NoError(t, err)
		require.Nil(t, other)

		anyUser, err := s.FindByIDForAnyUser(ctx, session.ID(), pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, userID, anyUser.UserID())

		byDevice, err := s.FindByDevice(ctx, laptop)
		require.NoError(t, err)
		require.Equal(t, session.ID(), byDevice.ID())
	})

	t.Run("advances the refresh version only from the expected one", func(t *testing.T) {
		advanced, err := s.AdvanceRefreshVersion(ctx, key, 1)
		require.NoError(t, err)
		require.Equal(t, 2, advanced.RefreshVersion())
		require.Equal(t, 1, advanced.AccessVersion())

		lost, err := s.AdvanceRefreshVersion(ctx, key, 1)
		require.NoError(t, err)
		require.Nil(t, lost)

		wrongUser, err := s.AdvanceRefreshVersion(ctx, models.Key{ID: session.ID(), UserID: otherUserID}, 2)
		require.NoError(t, err)
		require.Nil(t, wrongUser)
	})

	t.Run("bumps both versions", func(t *testing.T) {
		bumped, err := s.BumpVersions(ctx, key)
		require.NoError(t, err)
		require.Equal(t, 2, bumped.AccessVersion())
		require.Equal(t, 3, bumped.RefreshVersion())

		none, err := s.BumpVersions(ctx, models.Key{ID: uuid.NewString(), UserID: userID})
		require.NoError(t, err)
		require.Nil(t, none)
	})

	t.Run("marks a session used only when it was last used before the cutoff", func(t *testing.T) {
		before, err := s.FindByID(ctx, key, pgtx.Primary)
		require.NoError(t, err)
		require.NoError(t, s.MarkUsed(ctx, session.ID(), before.LastUsed().Add(-time.Hour)))
		unchanged, err := s.FindByID(ctx, key, pgtx.Primary)
		require.NoError(t, err)
		require.True(t, unchanged.LastUsed().Equal(before.LastUsed()))

		require.NoError(t, s.MarkUsed(ctx, session.ID(), before.LastUsed().Add(time.Hour)))
		marked, err := s.FindByID(ctx, key, pgtx.Primary)
		require.NoError(t, err)
		require.False(t, marked.LastUsed().Before(before.LastUsed()))
	})

	t.Run("pages a user's sessions with the total", func(t *testing.T) {
		second, err := s.Insert(ctx, phone)
		require.NoError(t, err)
		duplicate, err := s.Insert(ctx, phone)
		require.NoError(t, err)

		sessions, total, err := s.PageByUser(ctx, userID, store.Page{Offset: 0, Limit: 2})
		require.NoError(t, err)
		require.Equal(t, 3, total)
		require.Len(t, sessions, 2)
		rest, total, err := s.PageByUser(ctx, userID, store.Page{Offset: 2, Limit: 2})
		require.NoError(t, err)
		require.Equal(t, 3, total)
		require.Len(t, rest, 1)

		onPhone, err := s.PageByDevice(ctx, phone, "", 10)
		require.NoError(t, err)
		require.Len(t, onPhone, 2)
		require.Less(t, onPhone[0].ID(), onPhone[1].ID())
		after, err := s.PageByDevice(ctx, phone, onPhone[0].ID(), 10)
		require.NoError(t, err)
		require.Len(t, after, 1)
		require.Equal(t, onPhone[1].ID(), after[0].ID())
		require.ElementsMatch(t, []string{second.ID(), duplicate.ID()}, []string{onPhone[0].ID(), onPhone[1].ID()})
	})

	t.Run("deletes by key, by user agent and by user", func(t *testing.T) {
		deleted, err := s.Delete(ctx, models.Key{ID: session.ID(), UserID: otherUserID})
		require.NoError(t, err)
		require.Zero(t, deleted, "another user cannot delete the session")

		deleted, err = s.Delete(ctx, key)
		require.NoError(t, err)
		require.Equal(t, 1, deleted)

		require.NoError(t, s.DeleteByUserAgent(ctx, phone.UserAgent))
		_, total, err := s.PageByUser(ctx, userID, store.Page{Limit: 10})
		require.NoError(t, err)
		require.Zero(t, total)

		_, err = s.Insert(ctx, laptop)
		require.NoError(t, err)
		kept, err := s.Insert(ctx, models.Device{UserID: otherUserID, IP: "10.0.0.3", UserAgent: "other"})
		require.NoError(t, err)
		require.NoError(t, s.DeleteByUser(ctx, userID))
		_, total, err = s.PageByUser(ctx, userID, store.Page{Limit: 10})
		require.NoError(t, err)
		require.Zero(t, total)
		stillThere, err := s.FindByIDForAnyUser(ctx, kept.ID(), pgtx.Primary)
		require.NoError(t, err)
		require.NotNil(t, stillThere)
	})
}
