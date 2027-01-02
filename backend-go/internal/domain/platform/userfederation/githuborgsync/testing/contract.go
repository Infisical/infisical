package githuborgsynctest

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Fixtures are organizations that exist and have no config.
type Fixtures struct {
	OrgA, OrgB uuid.UUID
}

// RunStoreContract is the behavior the Postgres store and the fake share.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Millisecond)

	if found, err := s.FindByOrgID(ctx, fx.OrgA, pgtx.Primary); err != nil || found != nil {
		t.Fatalf("FindByOrgID before insert = %v, %v", found, err)
	}

	inserted, err := s.Insert(ctx, models.New(fx.OrgA, "acme", true, []byte("token"), now))
	if err != nil {
		t.Fatal(err)
	}
	found, err := s.FindByOrgID(ctx, fx.OrgA, pgtx.Primary)
	if err != nil || found == nil {
		t.Fatalf("FindByOrgID = %v, %v", found, err)
	}
	rec := found.Record()
	if rec.ID != inserted.ID() || rec.GithubOrgName != "acme" || !found.IsSyncEnabled() || string(rec.EncryptedGithubOrgAccessToken) != "token" || !rec.CreatedAt.Equal(now) {
		t.Fatalf("got %+v", rec)
	}
	if other, err := s.FindByOrgID(ctx, fx.OrgB, pgtx.Primary); err != nil || other != nil {
		t.Fatalf("another org sees the config: %v, %v", other, err)
	}

	t.Run("an org has one config", func(t *testing.T) {
		_, err := s.Insert(ctx, models.New(fx.OrgA, "globex", false, nil, now))
		var appErr *errutil.Error
		if !errors.As(err, &appErr) || appErr.Status != http.StatusBadRequest ||
			appErr.Message != "Organization "+fx.OrgA.String()+" already has GitHub Organization sync config." {
			t.Fatalf("got %v", err)
		}
		kept, _ := s.FindByOrgID(ctx, fx.OrgA, pgtx.Primary)
		if kept.GithubOrgName() != "acme" {
			t.Fatal("the config was replaced")
		}
	})

	t.Run("SaveConfiguration writes the name, state and token", func(t *testing.T) {
		off := false
		found.Reconfigure(models.Patch{GithubOrgName: "globex", IsActive: &off, EncryptedAccessToken: []byte("new")})
		saved, err := s.SaveConfiguration(ctx, found)
		if err != nil || saved == nil {
			t.Fatalf("got %v, %v", saved, err)
		}
		reread, _ := s.FindByOrgID(ctx, fx.OrgA, pgtx.Primary)
		if reread.GithubOrgName() != "globex" || reread.IsSyncEnabled() || string(reread.EncryptedAccessToken()) != "new" {
			t.Fatalf("got %+v", reread.Record())
		}
	})

	t.Run("a config without a token stores none", func(t *testing.T) {
		tokenless, err := s.Insert(ctx, models.New(fx.OrgB, "initech", false, nil, now))
		if err != nil || len(tokenless.EncryptedAccessToken()) != 0 {
			t.Fatalf("got %v, %v", tokenless, err)
		}
	})

	t.Run("Delete returns the config once", func(t *testing.T) {
		deleted, err := s.Delete(ctx, inserted.ID())
		if err != nil || deleted == nil || deleted.ID() != inserted.ID() {
			t.Fatalf("got %v, %v", deleted, err)
		}
		if again, err := s.Delete(ctx, inserted.ID()); err != nil || again != nil {
			t.Fatalf("second delete = %v, %v", again, err)
		}
		if saved, err := s.SaveConfiguration(ctx, found); err != nil || saved != nil {
			t.Fatalf("saving a deleted config = %v, %v", saved, err)
		}
		if gone, _ := s.FindByOrgID(ctx, fx.OrgA, pgtx.Primary); gone != nil {
			t.Fatal("still there")
		}
	})
}
