package appconnproviderstest

import (
	"bytes"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/domain/platform/appconnproviders/store"
)

// RunStoreContract is the behavior every store.Store must have. seed stores the record (with a
// fresh ID and an organization the store accepts) and returns it as stored.
func RunStoreContract(t *testing.T, s store.Store, seed func(t *testing.T, rec models.Record) models.Record) {
	t.Helper()
	ctx := t.Context()
	heroku := models.Record{Name: "heroku-prod", App: models.AppHeroku, Method: "auth-token", EncryptedCredentials: []byte("v1")}

	t.Run("write, list and find by name", func(t *testing.T) {
		rec := seed(t, heroku)
		newRecord := heroku
		newRecord.OrgID, newRecord.Name = rec.OrgID, "another"
		created, err := s.Create(ctx, newRecord)
		require.NoError(t, err)
		require.NotNil(t, created)
		require.NotEqual(t, uuid.Nil, created.ID())
		require.False(t, *created.Record().PlatformManaged)
		managedRecord := heroku
		managed := true
		managedRecord.OrgID, managedRecord.Name, managedRecord.PlatformManaged = rec.OrgID, "managed", &managed
		managedConn, err := s.Create(ctx, managedRecord)
		require.NoError(t, err)
		require.True(t, *managedConn.Record().PlatformManaged)
		_, err = s.Delete(ctx, managedConn.ID())
		require.NoError(t, err)
		count, err := s.CountInOrgTree(ctx, rec.OrgID)
		require.NoError(t, err)
		require.Equal(t, 2, count)
		items, err := s.List(ctx, heroku.App, rec.OrgID, "", false)
		require.NoError(t, err)
		require.Len(t, items, 2)
		got, err := s.FindByName(ctx, rec.OrgID, "", "another")
		require.NoError(t, err)
		require.Equal(t, created.ID(), got.ID())
		_, err = s.Create(ctx, newRecord)
		require.ErrorContains(t, err, "already exists")
		name := "renamed"
		saved, err := s.Update(ctx, created.ID(), models.Changes{Name: &name})
		require.NoError(t, err)
		require.Equal(t, name, saved.Record().Name)
		assertCredentials(t, s, created.ID(), "v1")
		missing, err := s.FindByName(ctx, rec.OrgID, "", "another")
		require.NoError(t, err)
		require.Nil(t, missing)
		items, err = s.List(ctx, models.AppOCI, rec.OrgID, "", true)
		require.NoError(t, err)
		require.Empty(t, items)
	})

	t.Run("find by id returns the stored connection", func(t *testing.T) {
		want := seed(t, heroku)
		got, err := s.FindByID(ctx, want.ID)
		if err != nil || got == nil {
			t.Fatalf("FindByID: %v, %v", got, err)
		}
		rec := got.Record()
		if rec.ID != want.ID || rec.Name != "heroku-prod" || rec.App != models.AppHeroku || rec.Method != "auth-token" ||
			rec.OrgID != want.OrgID || rec.ProjectID != nil || rec.GatewayID != nil || rec.GatewayPoolID != nil ||
			!bytes.Equal(rec.EncryptedCredentials, []byte("v1")) {
			t.Fatalf("unexpected connection: %+v", rec)
		}
	})

	t.Run("find by id of a missing connection is nil", func(t *testing.T) {
		got, err := s.FindByID(ctx, uuid.New())
		if err != nil || got != nil {
			t.Fatalf("want nil, nil; got %v, %v", got, err)
		}
	})

	t.Run("replace credentials unconditionally", func(t *testing.T) {
		rec := seed(t, heroku)
		ok, err := s.ReplaceCredentials(ctx, rec.ID, []byte("v2"), nil)
		if err != nil || !ok {
			t.Fatalf("ReplaceCredentials: %v, %v", ok, err)
		}
		assertCredentials(t, s, rec.ID, "v2")
	})

	t.Run("replace credentials only when unchanged", func(t *testing.T) {
		rec := seed(t, heroku)
		ok, err := s.ReplaceCredentials(ctx, rec.ID, []byte("v2"), []byte("stale"))
		if err != nil || ok {
			t.Fatalf("stale compare should not write: %v, %v", ok, err)
		}
		assertCredentials(t, s, rec.ID, "v1")

		ok, err = s.ReplaceCredentials(ctx, rec.ID, []byte("v2"), []byte("v1"))
		if err != nil || !ok {
			t.Fatalf("matching compare should write: %v, %v", ok, err)
		}
		assertCredentials(t, s, rec.ID, "v2")
	})

	t.Run("replace credentials of a missing connection writes nothing", func(t *testing.T) {
		ok, err := s.ReplaceCredentials(ctx, uuid.New(), []byte("v2"), nil)
		if err != nil || ok {
			t.Fatalf("want false, nil; got %v, %v", ok, err)
		}
	})
}

func assertCredentials(t *testing.T, s store.Store, id uuid.UUID, want string) {
	t.Helper()
	// The Postgres store reads from the replica pool, which is the same database in tests.
	got, err := s.FindByID(t.Context(), id)
	if err != nil || got == nil {
		t.Fatalf("FindByID: %v, %v", got, err)
	}
	if string(got.EncryptedCredentials()) != want {
		t.Fatalf("credentials = %q, want %q", got.EncryptedCredentials(), want)
	}
}
