package servicetokentest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/servicetoken/models"
	"github.com/infisical/api/internal/domain/platform/servicetoken/store"
)

// RunStoreContract is the behaviour every store.Store must have. newProject returns the ID of a
// project tokens can belong to (a real row for Postgres, any unique string for the fake).
func RunStoreContract(t *testing.T, s store.Store, newProject func(t *testing.T) string) {
	t.Helper()
	ctx := t.Context()
	newToken := func(t *testing.T, project string) *models.Token {
		t.Helper()
		token, err := models.New(models.NewInput{
			Name: "ci", ProjectID: project, CreatedBy: uuid.NewString(), SecretHash: "hash", EncryptedKey: "key", IV: "iv", Tag: "tag",
			Scopes:      []models.Scope{{Environment: "dev", SecretPath: "/"}},
			Permissions: []models.Permission{models.PermissionRead}, ExpiresInSeconds: 60,
		}, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		return token
	}

	t.Run("insert then find", func(t *testing.T) {
		token := newToken(t, newProject(t))
		stored, err := s.Insert(ctx, token)
		if err != nil {
			t.Fatalf("Insert: %v", err)
		}
		found, err := s.FindByID(ctx, token.ID())
		if err != nil || found == nil {
			t.Fatalf("FindByID = %v, %v", found, err)
		}
		record := found.Record()
		if record.Name != "ci" || len(record.Scopes) != 1 || record.Scopes[0].Environment != "dev" || !found.CanRead() || found.CanWrite() {
			t.Errorf("found = %+v", record)
		}
		if record.ExpiresAt == nil || stored.Record().SecretHash != "hash" || *record.EncryptedKey != "key" {
			t.Errorf("stored = %+v, found = %+v", stored.Record(), record)
		}
	})

	t.Run("a missing token is nil", func(t *testing.T) {
		found, err := s.FindByID(ctx, uuid.NewString())
		if err != nil || found != nil {
			t.Fatalf("FindByID = %v, %v", found, err)
		}
		deleted, err := s.DeleteByID(ctx, uuid.NewString())
		if err != nil || deleted != nil {
			t.Fatalf("DeleteByID = %v, %v", deleted, err)
		}
	})

	t.Run("count by project and delete", func(t *testing.T) {
		project, other := newProject(t), newProject(t)
		first, second := newToken(t, project), newToken(t, project)
		for _, token := range []*models.Token{first, second, newToken(t, other)} {
			if _, err := s.Insert(ctx, token); err != nil {
				t.Fatalf("Insert: %v", err)
			}
		}
		if count, err := s.CountByProjectOnPrimary(ctx, project); err != nil || count != 2 {
			t.Fatalf("count = %d, %v, want 2", count, err)
		}
		deleted, err := s.DeleteByID(ctx, first.ID())
		if err != nil || deleted == nil || deleted.ID() != first.ID() {
			t.Fatalf("DeleteByID = %v, %v", deleted, err)
		}
		if count, _ := s.CountByProjectOnPrimary(ctx, project); count != 1 {
			t.Errorf("count after delete = %d, want 1", count)
		}
	})
}
