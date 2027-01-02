package secretsharingtest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/store"
)

// Fixtures are rows the contract needs to exist: an organization and a user in it.
type Fixtures struct {
	OrgID  uuid.UUID
	UserID uuid.UUID
}

type Stores interface {
	store.Store
	store.AssetStore
}

func ptr[T any](v T) *T { return &v }

func share(fx Fixtures, identifier string, views *int) models.Record {
	return models.Record{
		Identifier: ptr(identifier), Type: models.TypeShare, AccessType: models.AccessOrganization,
		EncryptedSecret: []byte("cipher"), ExpiresAt: time.Now().Add(time.Hour).UTC().Truncate(time.Millisecond),
		ExpiresAfterViews: views, UserID: ptr(fx.UserID), OrgID: ptr(fx.OrgID),
		AuthorizedEmails: []string{"a@example.com"}, AllowExternalEmails: true, PasswordHash: ptr("hash"),
	}
}

func RunStoreContract(t *testing.T, s Stores, fx Fixtures) {
	ctx := context.Background()
	hexID := func() string { return uuid.NewString()[:8] + "ab" }

	t.Run("create and find by identifier", func(t *testing.T) {
		id := hexID()
		created, err := s.Create(ctx, share(fx, id, ptr(2)))
		if err != nil {
			t.Fatal(err)
		}
		found, err := s.FindShare(ctx, id, true)
		if err != nil || found == nil {
			t.Fatalf("FindShare: %v %v", found, err)
		}
		rec := found.Record()
		if rec.ID != created.Record().ID || string(rec.EncryptedSecret) != "cipher" || len(rec.AuthorizedEmails) != 1 ||
			!rec.AllowExternalEmails || *rec.ExpiresAfterViews != 2 || !found.IsPasswordProtected() {
			t.Fatalf("unexpected record: %+v", rec)
		}
		if missing, err := s.FindShare(ctx, "ffff", true); err != nil || missing != nil {
			t.Fatalf("missing share: %v %v", missing, err)
		}
	})

	t.Run("record view uses up a view and scrub clears the value", func(t *testing.T) {
		id := hexID()
		created, _ := s.Create(ctx, share(fx, id, ptr(1)))
		if err := s.RecordView(ctx, created.Record().ID); err != nil {
			t.Fatal(err)
		}
		found, _ := s.FindShare(ctx, id, true)
		if rec := found.Record(); *rec.ExpiresAfterViews != 0 || rec.LastViewedAt == nil {
			t.Fatalf("view not recorded: %+v", rec)
		}
		if err := s.Scrub(ctx, created.Record().ID); err != nil {
			t.Fatal(err)
		}
		found, _ = s.FindShare(ctx, id, true)
		if found.Record().EncryptedSecret != nil {
			t.Fatal("scrub kept the value")
		}
	})

	t.Run("unlimited views stay unlimited", func(t *testing.T) {
		id := hexID()
		created, _ := s.Create(ctx, share(fx, id, nil))
		_ = s.RecordView(ctx, created.Record().ID)
		found, _ := s.FindShare(ctx, id, true)
		if found.Record().ExpiresAfterViews != nil {
			t.Fatal("unlimited share got a view limit")
		}
	})

	t.Run("list and count by owner newest first", func(t *testing.T) {
		owner := store.Owner{OrgID: fx.OrgID, UserID: ptr(fx.UserID), Type: models.TypeShare}
		before, _ := s.CountByOwner(ctx, owner)
		first, _ := s.Create(ctx, share(fx, hexID(), nil))
		second, _ := s.Create(ctx, share(fx, hexID(), nil))
		count, err := s.CountByOwner(ctx, owner)
		if err != nil || count != before+2 {
			t.Fatalf("count = %d, %v", count, err)
		}
		list, err := s.ListByOwner(ctx, owner, 0, 2)
		if err != nil || len(list) != 2 || list[0].Record().ID != second.Record().ID || list[1].Record().ID != first.Record().ID {
			t.Fatalf("list order wrong: %v", err)
		}
		other := store.Owner{OrgID: fx.OrgID, IdentityID: ptr(uuid.New()), Type: models.TypeShare}
		if n, _ := s.CountByOwner(ctx, other); n != 0 {
			t.Fatalf("other owner count = %d", n)
		}
	})

	t.Run("delete returns the row", func(t *testing.T) {
		created, _ := s.Create(ctx, share(fx, hexID(), nil))
		deleted, err := s.Delete(ctx, created.Record().ID)
		if err != nil || deleted == nil || deleted.Record().ID != created.Record().ID {
			t.Fatalf("Delete: %v %v", deleted, err)
		}
		if again, err := s.Delete(ctx, created.Record().ID); err != nil || again != nil {
			t.Fatalf("second delete: %v %v", again, err)
		}
	})

	t.Run("assets upsert, list and delete", func(t *testing.T) {
		if err := s.UpsertAsset(ctx, fx.OrgID, models.AssetBrandLogo, models.Asset{ContentType: "image/png", Data: []byte{1}}); err != nil {
			t.Fatal(err)
		}
		if err := s.UpsertAsset(ctx, fx.OrgID, models.AssetBrandLogo, models.Asset{ContentType: "image/jpeg", Data: []byte{2, 3}}); err != nil {
			t.Fatal(err)
		}
		asset, err := s.FindAsset(ctx, fx.OrgID, models.AssetBrandLogo)
		if err != nil || asset == nil || asset.ContentType != "image/jpeg" || len(asset.Data) != 2 {
			t.Fatalf("FindAsset: %+v %v", asset, err)
		}
		types, _ := s.ListAssetTypes(ctx, fx.OrgID)
		if len(types) != 1 || types[0] != models.AssetBrandLogo {
			t.Fatalf("types = %v", types)
		}
		if err := s.DeleteAssets(ctx, fx.OrgID, models.AssetBrandLogo); err != nil {
			t.Fatal(err)
		}
		if asset, _ := s.FindAsset(ctx, fx.OrgID, models.AssetBrandLogo); asset != nil {
			t.Fatal("asset not deleted")
		}
	})
}
