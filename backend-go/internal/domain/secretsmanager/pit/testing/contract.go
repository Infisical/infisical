package pittest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/store"
)

// Fixtures creates a fresh folder and seeds commits on it in the backing database.
type Fixtures interface {
	Folder(t *testing.T) uuid.UUID
	Commit(t *testing.T, folderID uuid.UUID, spec CommitSpec) uuid.UUID
}

// RunStoreContract checks the behavior every Store implementation must share.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

	seed := func(t *testing.T) (uuid.UUID, []uuid.UUID) {
		folderID := fx.Folder(t)
		ids := []uuid.UUID{
			fx.Commit(t, folderID, CommitSpec{ActorType: "user", ActorID: "u1", ActorName: "alice@old", Message: "initial import", CreatedAt: base,
				Changes: []ChangeSpec{{Secret: true, Name: "DB_URL", ChangeType: models.ChangeAdd}, {Secret: true, Name: "API_KEY", ChangeType: models.ChangeAdd}}}),
			fx.Commit(t, folderID, CommitSpec{ActorType: "identity", ActorID: "i1", ActorName: "ci-bot", Message: "rotate 100%_keys", CreatedAt: base.Add(time.Hour),
				Changes: []ChangeSpec{{Secret: true, Name: "API_KEY", ChangeType: models.ChangeAdd, IsUpdate: true}, {Name: "nested", ChangeType: models.ChangeDelete}}}),
			fx.Commit(t, folderID, CommitSpec{ActorType: "user", ActorID: "u1", ActorName: "alice", Message: "personal only", CreatedAt: base.Add(2 * time.Hour),
				Changes: []ChangeSpec{{Secret: true, Name: "MY_OVERRIDE", ChangeType: models.ChangeAdd, Personal: true}}}),
			fx.Commit(t, folderID, CommitSpec{ActorType: "user", ActorID: "u1", ActorName: "alice", CreatedAt: base.Add(3 * time.Hour),
				Changes: []ChangeSpec{{Secret: true, Name: "DB_URL", ChangeType: models.ChangeDelete}, {Secret: true, Name: "MINE", ChangeType: models.ChangeAdd, Personal: true}}}),
		}
		return folderID, ids
	}

	t.Run("CountByFolder leaves out personal-only commits", func(t *testing.T) {
		folderID, _ := seed(t)
		n, err := s.CountByFolder(ctx, folderID)
		require.NoError(t, err)
		require.Equal(t, 3, n)
		n, err = s.CountByFolder(ctx, uuid.New())
		require.NoError(t, err)
		require.Zero(t, n)
	})

	t.Run("ListByFolder sorts, pages and counts shared changes", func(t *testing.T) {
		folderID, ids := seed(t)
		page, err := s.ListByFolder(ctx, folderID, models.ListOptions{Limit: 2, Sort: models.SortDesc})
		require.NoError(t, err)
		require.Equal(t, 3, page.Total)
		require.True(t, page.HasMore)
		require.Equal(t, []uuid.UUID{ids[3], ids[1]}, []uuid.UUID{page.Commits[0].ID, page.Commits[1].ID})
		require.Nil(t, page.Commits[0].Message)
		require.Equal(t, models.Summary{SecretCount: 1, DeletedCount: 1}, models.Summarize(page.Commits[0].ChangeCounts))
		require.Equal(t, models.Summary{SecretCount: 1, FolderCount: 1, UpdatedCount: 1, DeletedCount: 1}, models.Summarize(page.Commits[1].ChangeCounts))

		page, err = s.ListByFolder(ctx, folderID, models.ListOptions{Offset: 2, Limit: 2, Sort: models.SortDesc})
		require.NoError(t, err)
		require.False(t, page.HasMore)
		require.Len(t, page.Commits, 1)
		require.Equal(t, ids[0], page.Commits[0].ID)
		require.Equal(t, "initial import", *page.Commits[0].Message)

		page, err = s.ListByFolder(ctx, folderID, models.ListOptions{Limit: 1, Sort: models.SortAsc})
		require.NoError(t, err)
		require.Equal(t, ids[0], page.Commits[0].ID)
		require.Equal(t, folderID, page.Commits[0].FolderID)
		require.Equal(t, "user", page.Commits[0].ActorType)
	})

	t.Run("ListByFolder filters by author and search", func(t *testing.T) {
		folderID, ids := seed(t)
		list := func(opts models.ListOptions) []uuid.UUID {
			opts.Limit, opts.Sort = 20, models.SortAsc
			page, err := s.ListByFolder(ctx, folderID, opts)
			require.NoError(t, err)
			require.Equal(t, len(page.Commits), page.Total)
			got := []uuid.UUID{}
			for _, c := range page.Commits {
				got = append(got, c.ID)
			}
			return got
		}
		require.Equal(t, []uuid.UUID{ids[1]}, list(models.ListOptions{ActorType: "identity"}))
		require.Equal(t, []uuid.UUID{ids[0], ids[3]}, list(models.ListOptions{ActorID: "u1"}))
		require.Equal(t, []uuid.UUID{ids[1]}, list(models.ListOptions{Search: "100%_"}))
		require.Empty(t, list(models.ListOptions{Search: "1000"}))
		require.Equal(t, []uuid.UUID{ids[0], ids[3]}, list(models.ListOptions{Search: "db_url"}))
		require.Equal(t, []uuid.UUID{ids[1]}, list(models.ListOptions{Search: "NESTED"}))
		require.Empty(t, list(models.ListOptions{Search: "MINE"}))
		require.Equal(t, []uuid.UUID{ids[1]}, list(models.ListOptions{Search: "ci-bot"}))
		require.Empty(t, list(models.ListOptions{Search: "personal only"}))
		require.Equal(t, []uuid.UUID{ids[3]}, list(models.ListOptions{Search: ids[3].String()[:8]}))
	})

	t.Run("ListAuthors returns each author once with the latest name", func(t *testing.T) {
		folderID, _ := seed(t)
		authors, err := s.ListAuthors(ctx, folderID)
		require.NoError(t, err)
		require.Len(t, authors, 2)
		require.Equal(t, "identity", authors[0].ActorType)
		require.Equal(t, "i1", *authors[0].ActorID)
		require.Equal(t, "ci-bot", *authors[0].Name)
		require.Equal(t, "user", authors[1].ActorType)
		require.Equal(t, "alice", *authors[1].Name)
	})
}
