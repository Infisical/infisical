package projectaccessrequesttest

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectaccessrequest/models"
	"github.com/infisical/api/internal/domain/platform/projectaccessrequest/store"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
)

// Fixture is a project in an org and a user who can request access to it.
type Fixture struct {
	ProjectID string
	OrgID     uuid.UUID
	UserID    uuid.UUID
}

func pending(t *testing.T, f Fixture, comment string) *models.Request {
	t.Helper()
	r, err := models.NewPending(models.NewInput{
		ProjectID: f.ProjectID, ProjectType: projectmodels.TypePAM, RequesterUserID: f.UserID, Comment: comment,
	}, time.Now())
	require.NoError(t, err)
	return r
}

// RunStoreContract is the behaviour every store.Store must have. newFixture returns a fresh project
// in a fresh org and a fresh user.
func RunStoreContract(t *testing.T, s store.Store, newFixture func(t *testing.T) Fixture) {
	t.Helper()
	ctx := t.Context()

	t.Run("upsert then list pending in org", func(t *testing.T) {
		f := newFixture(t)
		saved, err := s.UpsertPending(ctx, pending(t, f, "first"))
		require.NoError(t, err)
		rec := saved.Record()
		require.Equal(t, f.ProjectID, rec.ProjectID)
		require.Equal(t, models.StatusPending, rec.Status)
		require.Equal(t, "first", *rec.Comment)
		require.False(t, rec.CreatedAt.IsZero())

		list, err := s.ListPendingInOrg(ctx, f.UserID, f.OrgID)
		require.NoError(t, err)
		require.Len(t, list, 1)
		require.Equal(t, f.ProjectID, list[0].ProjectID)
	})

	t.Run("asking again replaces the comment and keeps one row", func(t *testing.T) {
		f := newFixture(t)
		_, err := s.UpsertPending(ctx, pending(t, f, "first"))
		require.NoError(t, err)
		again, err := s.UpsertPending(ctx, pending(t, f, ""))
		require.NoError(t, err)
		require.Nil(t, again.Record().Comment)
		list, err := s.ListPendingInOrg(ctx, f.UserID, f.OrgID)
		require.NoError(t, err)
		require.Len(t, list, 1)
	})

	t.Run("other orgs and requesters are not listed", func(t *testing.T) {
		f := newFixture(t)
		_, err := s.UpsertPending(ctx, pending(t, f, "x"))
		require.NoError(t, err)
		list, err := s.ListPendingInOrg(ctx, f.UserID, uuid.New())
		require.NoError(t, err)
		require.Empty(t, list)
		list, err = s.ListPendingInOrg(ctx, uuid.New(), f.OrgID)
		require.NoError(t, err)
		require.Empty(t, list)
	})
}
