package integrationauthtest

import (
	"bytes"
	"context"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/models"
	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/store"
)

// RunStoreContract checks s against the behavior the service relies on. newProject must return
// the ID of a fresh project each call.
func RunStoreContract(t *testing.T, s store.Store, newProject func(t *testing.T) string) {
	ctx := context.Background()
	ns, url := "team-a", "https://vault.example.com"

	create := func(t *testing.T, projectID string, kind models.Kind) *models.IntegrationAuth {
		t.Helper()
		a := models.NewIntegrationAuth(projectID, models.Target{Kind: kind, Namespace: &ns, URL: &url})
		a.SetAccessToken(models.Sealed{KMS: []byte("kms-token")})
		a.SetAccessID(models.Sealed{Legacy: &models.LegacyCiphertext{Ciphertext: "c", IV: "i", Tag: "t"}})
		created, err := s.Create(ctx, a)
		if err != nil || created == nil || created.ID == "" {
			t.Fatalf("Create = %+v, %v", created, err)
		}
		return created
	}

	t.Run("Create then FindByID round-trips every column", func(t *testing.T) {
		projectID := newProject(t)
		created := create(t, projectID, models.KindGCPSecretManager)
		got, err := s.FindByID(ctx, created.ID)
		if err != nil || got == nil {
			t.Fatalf("FindByID: %v, %v", got, err)
		}
		if got.ProjectID != projectID || got.Integration != "gcp-secret-manager" || *got.Namespace != ns || *got.URL != url ||
			got.Algorithm != "aes-256-gcm" || got.KeyEncoding != "utf8" || got.Metadata["authMethod"] != "serviceAccount" {
			t.Fatalf("FindByID = %+v", got)
		}
		if !bytes.Equal(got.Access.KMS, []byte("kms-token")) || got.Access.Legacy != nil {
			t.Fatalf("Access = %+v", got.Access)
		}
		if got.AccessID.KMS != nil || got.AccessID.Legacy == nil || *got.AccessID.Legacy != (models.LegacyCiphertext{Ciphertext: "c", IV: "i", Tag: "t"}) {
			t.Fatalf("AccessID = %+v", got.AccessID)
		}
		if !got.Refresh.IsEmpty() || !got.AWSRoleARN.IsEmpty() || got.CreatedAt.IsZero() {
			t.Fatalf("unset columns = %+v", got)
		}
	})

	t.Run("Create keeps given timestamps", func(t *testing.T) {
		projectID := newProject(t)
		source := create(t, projectID, models.KindGitHub)
		copied, err := s.Create(ctx, source.CopyTo(newProject(t)))
		if err != nil || copied.ID == source.ID || !copied.CreatedAt.Equal(source.CreatedAt) {
			t.Fatalf("Create(copy) = %+v, %v", copied, err)
		}
	})

	t.Run("CountByProject counts only the project", func(t *testing.T) {
		projectID := newProject(t)
		create(t, projectID, models.KindGitHub)
		create(t, projectID, models.KindHeroku)
		create(t, newProject(t), models.KindGitHub)
		if n, err := s.CountByProject(ctx, projectID); err != nil || n != 2 {
			t.Fatalf("CountByProject = %d, %v", n, err)
		}
	})

	t.Run("Save writes credentials and target", func(t *testing.T) {
		a := create(t, newProject(t), models.KindAWSSecretManager)
		a.SetAWSRoleARN(models.Sealed{KMS: []byte("arn")})
		expires := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)
		a.AccessExpiresAt = &expires
		saved, err := s.Save(ctx, a)
		if err != nil || saved == nil {
			t.Fatalf("Save: %v, %v", saved, err)
		}
		got, _ := s.FindByID(ctx, a.ID)
		if got.Access.KMS != nil || got.AccessID.Legacy == nil || !bytes.Equal(got.AWSRoleARN.KMS, []byte("arn")) ||
			!got.AccessExpiresAt.Equal(expires) {
			t.Fatalf("after Save = %+v", got)
		}
	})

	t.Run("missing ids are nil, not errors", func(t *testing.T) {
		const missing = "00000000-0000-4000-8000-000000000000"
		for _, id := range []string{missing, "not-a-uuid"} {
			if got, err := s.FindByID(ctx, id); got != nil || err != nil {
				t.Fatalf("FindByID(%s) = %v, %v", id, got, err)
			}
			if got, err := s.Delete(ctx, id); got != nil || err != nil {
				t.Fatalf("Delete(%s) = %v, %v", id, got, err)
			}
		}
		if got, err := s.Save(ctx, &models.IntegrationAuth{ID: missing, Integration: "github", Algorithm: "a", KeyEncoding: "k"}); got != nil || err != nil {
			t.Fatalf("Save(missing) = %v, %v", got, err)
		}
	})

	t.Run("Delete returns the removed row", func(t *testing.T) {
		a := create(t, newProject(t), models.KindGitHub)
		deleted, err := s.Delete(ctx, a.ID)
		if err != nil || deleted == nil || deleted.ID != a.ID {
			t.Fatalf("Delete = %v, %v", deleted, err)
		}
		if got, _ := s.FindByID(ctx, a.ID); got != nil {
			t.Fatal("row still present after Delete")
		}
	})

	t.Run("DeleteByIntegration removes only that integration in that project", func(t *testing.T) {
		projectID, other := newProject(t), newProject(t)
		create(t, projectID, models.KindGitHub)
		create(t, projectID, models.KindGitHub)
		kept := create(t, projectID, models.KindHeroku)
		elsewhere := create(t, other, models.KindGitHub)
		deleted, err := s.DeleteByIntegration(ctx, projectID, "github")
		if err != nil || len(deleted) != 2 {
			t.Fatalf("DeleteByIntegration = %d, %v", len(deleted), err)
		}
		for _, id := range []string{kept.ID, elsewhere.ID} {
			if got, _ := s.FindByID(ctx, id); got == nil {
				t.Fatalf("%s was deleted", id)
			}
		}
		if empty, err := s.DeleteByIntegration(ctx, projectID, "github"); err != nil || empty == nil || len(empty) != 0 {
			t.Fatalf("second DeleteByIntegration = %v, %v", empty, err)
		}
	})
}
