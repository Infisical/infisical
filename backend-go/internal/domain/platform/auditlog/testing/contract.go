package auditlogtest

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlog/store"
)

// NewLog returns a storable log of a new user in org, created at the given time.
func NewLog(org string, createdAt time.Time, eventType string, eventMetadata map[string]any) *models.Log {
	return &models.Log{
		ID: uuid.NewString(), OrgID: org, Actor: "user",
		ActorMetadata: map[string]any{"userId": uuid.NewString(), "email": "a@example.com"},
		EventType:     eventType, EventMetadata: eventMetadata,
		IPAddress: "127.0.0.1", UserAgent: "cli", UserAgentType: "cli",
		CreatedAt: createdAt, UpdatedAt: createdAt, ExpiresAt: createdAt.Add(24 * time.Hour),
	}
}

func ids(logs []*models.Log) []string {
	out := make([]string, len(logs))
	for i, log := range logs {
		out[i] = log.ID
	}
	return out
}

// RunStoreContract is the behavior every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store) {
	t.Helper()
	ctx := t.Context()
	base := time.Now().UTC().Truncate(time.Millisecond).Add(-time.Hour)
	window := func(org string) *models.Filter {
		return &models.Filter{OrgID: org, StartDate: base.Add(-time.Hour), EndDate: base.Add(time.Hour)}
	}
	page := models.Page{Limit: 100}

	t.Run("insert is idempotent and find returns newest first", func(t *testing.T) {
		org := uuid.NewString()
		older := NewLog(org, base, "get-secret", map[string]any{"environment": "dev", "secretPath": "/", "secretKey": "A"})
		newer := NewLog(org, base.Add(time.Minute), "create-secret", map[string]any{"environment": "prod"})
		newer.ProjectID, newer.ProjectName = "project-1", "Project"
		other := NewLog(uuid.NewString(), base, "get-secret", map[string]any{})
		require.NoError(t, s.InsertBatch(ctx, []*models.Log{older, newer, other}))

		replayed := *older
		replayed.EventType = "changed"
		require.NoError(t, s.InsertBatch(ctx, []*models.Log{&replayed}))

		found, err := s.Find(ctx, window(org), page)
		require.NoError(t, err)
		require.Equal(t, []string{newer.ID, older.ID}, ids(found))
		require.Equal(t, "get-secret", found[1].EventType, "a replayed id keeps the first write")
		require.Equal(t, "Project", found[0].ProjectName)
		require.Empty(t, found[1].ProjectID)
		require.Equal(t, older.ActorMetadata, found[1].ActorMetadata)
		require.Equal(t, older.EventMetadata, found[1].EventMetadata)
		require.WithinDuration(t, older.CreatedAt, found[1].CreatedAt, 0)
		require.WithinDuration(t, older.ExpiresAt, found[1].ExpiresAt, 0)

		found, err = s.Find(ctx, window(org), models.Page{Limit: 1, Offset: 1})
		require.NoError(t, err)
		require.Equal(t, []string{older.ID}, ids(found))

		count, err := s.CountMatches(ctx, window(org), 100)
		require.NoError(t, err)
		require.Equal(t, 2, count)
		count, err = s.CountMatches(ctx, window(org), 1)
		require.NoError(t, err)
		require.Equal(t, 1, count, "counting stops at the limit")
	})

	RunReaderContract(t, s, s)

	t.Run("approximate row count", func(t *testing.T) {
		count, err := s.ApproximateRowCount(ctx)
		require.NoError(t, err)
		require.GreaterOrEqual(t, count, int64(0))
	})

	t.Run("delete expired honors the limit and keeps live logs", func(t *testing.T) {
		org := uuid.NewString()
		now := base.Add(30 * time.Minute)
		expired := func() *models.Log {
			log := NewLog(org, base, "get-secret", map[string]any{})
			log.ExpiresAt = base.Add(time.Minute)
			return log
		}
		live := NewLog(org, base, "get-secret", map[string]any{})
		require.NoError(t, s.InsertBatch(ctx, []*models.Log{expired(), expired(), expired(), live}))

		// Other subtests leave no expired logs behind, so the counts are exact.
		deleted, err := s.DeleteExpired(ctx, now, 2)
		require.NoError(t, err)
		require.Equal(t, 2, deleted)
		deleted, err = s.DeleteExpired(ctx, now, 2)
		require.NoError(t, err)
		require.Equal(t, 1, deleted)
		deleted, err = s.DeleteExpired(ctx, now, 2)
		require.NoError(t, err)
		require.Zero(t, deleted)

		found, err := s.Find(ctx, window(org), page)
		require.NoError(t, err)
		require.Equal(t, []string{live.ID}, ids(found))
	})
}

// RunReaderContract is the part of the contract every storage backend meets: filtering and paging.
func RunReaderContract(t *testing.T, r store.Reader, w store.Writer) {
	t.Helper()
	ctx := t.Context()
	base := time.Now().UTC().Truncate(time.Millisecond).Add(-time.Hour)
	window := func(org string) *models.Filter {
		return &models.Filter{OrgID: org, StartDate: base.Add(-time.Hour), EndDate: base.Add(time.Hour)}
	}
	page := models.Page{Limit: 100}

	t.Run("filters", func(t *testing.T) {
		org := uuid.NewString()
		read := NewLog(org, base, "get-secret", map[string]any{"environment": "dev", "secretPath": "/app", "secretKey": "A"})
		bulk := NewLog(org, base.Add(time.Second), "create-secrets", map[string]any{
			"environment": "dev", "secretPath": "/app", "secrets": []any{map[string]any{"secretKey": "B"}},
		})
		bulk.ProjectID, bulk.Actor, bulk.UserAgentType = "project-1", "identity", "web"
		bulk.ActorMetadata = map[string]any{"identityId": "identity-1"}
		require.NoError(t, w.InsertBatch(ctx, []*models.Log{read, bulk}))

		cases := map[string]struct {
			narrow func(*models.Filter)
			want   []string
		}{
			"time window end is exclusive": {func(f *models.Filter) { f.EndDate = bulk.CreatedAt }, []string{read.ID}},
			"project":                      {func(f *models.Filter) { f.ProjectID = "project-1" }, []string{bulk.ID}},
			"actor type":                   {func(f *models.Filter) { f.ActorType = "user" }, []string{read.ID}},
			"one actor": {func(f *models.Filter) {
				f.ActorMetadataKey, f.ActorMetadataValue = "identityId", "identity-1"
			}, []string{bulk.ID}},
			"user agent type":      {func(f *models.Filter) { f.UserAgentType = "web" }, []string{bulk.ID}},
			"event types":          {func(f *models.Filter) { f.EventTypes = []string{"get-secret"} }, []string{read.ID}},
			"no event types":       {func(f *models.Filter) { f.EventTypes = []string{} }, []string{}},
			"excluded event types": {func(f *models.Filter) { f.ExcludedEventTypes = []string{"get-secret"} }, []string{bulk.ID}},
			"event metadata":       {func(f *models.Filter) { f.EventMetadata = map[string]string{"secretKey": "A"} }, []string{read.ID}},
			"secret location": {func(f *models.Filter) {
				f.Secret = models.SecretFilter{Environment: "dev", SecretPath: "/app"}
			}, []string{bulk.ID, read.ID}},
			"secret key":                 {func(f *models.Filter) { f.Secret.SecretKey = "A" }, []string{read.ID}},
			"secret key in a bulk event": {func(f *models.Filter) { f.Secret.SecretKey = "B" }, []string{bulk.ID}},
			"secret path miss":           {func(f *models.Filter) { f.Secret.SecretPath = "/other" }, []string{}},
		}
		for name, tc := range cases {
			filter := window(org)
			tc.narrow(filter)
			found, err := r.Find(ctx, filter, page)
			require.NoError(t, err, name)
			require.Equal(t, tc.want, ids(found), name)
		}
	})

	t.Run("find older pages newest first without skipping logs in the same instant", func(t *testing.T) {
		org := uuid.NewString()
		logs := []*models.Log{
			NewLog(org, base, "get-secrets", map[string]any{}), NewLog(org, base, "get-secrets", map[string]any{}),
			NewLog(org, base.Add(time.Microsecond), "get-secrets", map[string]any{}), NewLog(org, base.Add(time.Second), "get-secrets", map[string]any{}),
		}
		require.NoError(t, w.InsertBatch(ctx, logs))

		var seen []string
		var cursor *models.Cursor
		for {
			page, err := r.FindOlder(ctx, window(org), cursor, 1)
			require.NoError(t, err)
			if len(page) == 0 {
				break
			}
			seen = append(seen, page[0].ID)
			cursor = models.CursorOf(page[0])
		}
		require.Len(t, seen, 4)
		require.Equal(t, []string{logs[3].ID, logs[2].ID}, seen[:2])
		require.ElementsMatch(t, []string{logs[0].ID, logs[1].ID}, seen[2:])
	})
}
