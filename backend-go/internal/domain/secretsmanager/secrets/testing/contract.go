package secretstest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/store"
)

// Folder is a secret folder the store can attach secrets to, with the tags and user that may be linked to them.
type Folder struct {
	ID     uuid.UUID
	TagIDs []uuid.UUID
	UserID uuid.UUID
}

func newSecret(t *testing.T, folder Folder, key string, typ models.Type, userID *uuid.UUID) *models.Secret {
	t.Helper()
	secret, err := models.New(models.NewInput{
		Key: key, Type: typ, UserID: userID, FolderID: folder.ID,
		EncryptedValue: []byte("cipher-" + key), TagIDs: folder.TagIDs,
	})
	if err != nil {
		t.Fatal(err)
	}
	return secret
}

// RunStoreContract is the behaviour every store.Store must have. newFolder returns a folder with two tags
// and a user (real rows for Postgres, any IDs for the fake).
func RunStoreContract(t *testing.T, s store.Store, newFolder func(t *testing.T) Folder) {
	t.Helper()
	ctx := t.Context()
	actor := models.Actor{Type: "platform"}

	t.Run("create then find by key and id", func(t *testing.T) {
		folder := newFolder(t)
		created, err := s.Create(ctx, newSecret(t, folder, "DB_URL", models.TypeShared, nil), actor)
		if err != nil {
			t.Fatal(err)
		}
		rec := created.Record()
		if rec.CreatedAt.IsZero() || rec.Version != 1 || len(rec.TagIDs) != 2 {
			t.Fatalf("unexpected created secret: %+v", rec)
		}
		found, err := s.Find(ctx, store.Key{FolderID: folder.ID, Key: "DB_URL", Type: models.TypeShared})
		if err != nil || found == nil || found.Record().ID != rec.ID || string(found.Record().EncryptedValue) != "cipher-DB_URL" {
			t.Fatalf("find by key: %v %+v", err, found)
		}
		byID, err := s.FindByID(ctx, rec.ID)
		if err != nil || byID == nil || len(byID.Record().TagIDs) != 2 {
			t.Fatalf("find by id: %v %+v", err, byID)
		}
		missing, err := s.Find(ctx, store.Key{FolderID: folder.ID, Key: "OTHER", Type: models.TypeShared})
		if err != nil || missing != nil {
			t.Fatalf("missing key: %v %+v", err, missing)
		}
	})

	t.Run("personal override is found only for its user", func(t *testing.T) {
		folder := newFolder(t)
		if _, err := s.Create(ctx, newSecret(t, folder, "API", models.TypePersonal, &folder.UserID), actor); err != nil {
			t.Fatal(err)
		}
		other := uuid.New()
		if got, _ := s.Find(ctx, store.Key{FolderID: folder.ID, Key: "API", Type: models.TypePersonal, UserID: &other}); got != nil {
			t.Fatal("override visible to another user")
		}
		if got, _ := s.Find(ctx, store.Key{FolderID: folder.ID, Key: "API", Type: models.TypePersonal, UserID: &folder.UserID}); got == nil {
			t.Fatal("override not found for its user")
		}
		if got, _ := s.Find(ctx, store.Key{FolderID: folder.ID, Key: "API", Type: models.TypeShared}); got != nil {
			t.Fatal("override found as shared")
		}
	})

	t.Run("save bumps version and records it", func(t *testing.T) {
		folder := newFolder(t)
		created, err := s.Create(ctx, newSecret(t, folder, "TOKEN", models.TypeShared, nil), actor)
		if err != nil {
			t.Fatal(err)
		}
		if err := created.Apply(models.Change{EncryptedValue: []byte("v2"), ReplaceTags: true, TagIDs: folder.TagIDs[:1]}); err != nil {
			t.Fatal(err)
		}
		saved, err := s.Save(ctx, created, actor)
		if err != nil || saved == nil {
			t.Fatalf("save: %v", err)
		}
		if saved.Record().Version != 2 || string(saved.Record().EncryptedValue) != "v2" || len(saved.Record().TagIDs) != 1 {
			t.Fatalf("unexpected saved secret: %+v", saved.Record())
		}
		versions, err := s.Versions(ctx, saved.Record().ID)
		if err != nil || len(versions) != 2 || versions[0].Secret.Version != 2 || string(versions[1].Secret.EncryptedValue) != "cipher-TOKEN" {
			t.Fatalf("versions: %v %+v", err, versions)
		}
	})

	t.Run("deleting a shared secret removes its personal overrides", func(t *testing.T) {
		folder := newFolder(t)
		for _, sec := range []*models.Secret{
			newSecret(t, folder, "KEEP", models.TypeShared, nil),
			newSecret(t, folder, "GONE", models.TypeShared, nil),
			newSecret(t, folder, "GONE", models.TypePersonal, &folder.UserID),
		} {
			if _, err := s.Create(ctx, sec, actor); err != nil {
				t.Fatal(err)
			}
		}
		deleted, err := s.Delete(ctx, store.Key{FolderID: folder.ID, Key: "GONE", Type: models.TypeShared})
		if err != nil || len(deleted) != 2 {
			t.Fatalf("delete: %v %d", err, len(deleted))
		}
		if got, _ := s.Find(ctx, store.Key{FolderID: folder.ID, Key: "KEEP", Type: models.TypeShared}); got == nil {
			t.Fatal("unrelated secret deleted")
		}
		deleted, err = s.Delete(ctx, store.Key{FolderID: folder.ID, Key: "GONE", Type: models.TypeShared})
		if err != nil || len(deleted) != 0 {
			t.Fatalf("second delete: %v %d", err, len(deleted))
		}
	})
}
