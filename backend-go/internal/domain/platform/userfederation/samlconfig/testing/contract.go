package samlconfigtest

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RunStoreContract is the behavior the Postgres store and the fake share. orgA and orgB exist and
// have no SAML config.
func RunStoreContract(t *testing.T, s store.Store, orgA, orgB uuid.UUID) {
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Millisecond)
	signal := "mfa"
	build := func(orgID uuid.UUID, isActive bool) *models.Config {
		config, err := models.New(orgID, models.Settings{
			AuthProvider: models.ProviderOkta, IsActive: isActive, MfaSignalAttribute: &signal, MfaAuthnContexts: []string{"a", "b"},
			EncryptedSamlEntryPoint: []byte("entry"), EncryptedSamlIssuer: []byte("issuer"), EncryptedSamlCertificate: []byte("cert"),
		}, true, now)
		if err != nil {
			t.Fatal(err)
		}
		return config
	}
	mustFind := func(orgID uuid.UUID) *models.Config {
		t.Helper()
		config, err := s.FindByOrgID(ctx, orgID, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		return config
	}

	if mustFind(orgA) != nil {
		t.Fatal("found a config before insert")
	}
	inserted, err := s.Insert(ctx, build(orgA, true))
	if err != nil {
		t.Fatal(err)
	}
	rec := mustFind(orgA).Record()
	if rec.ID != inserted.ID() || rec.AuthProvider != models.ProviderOkta || !rec.IsActive || *rec.MfaSignalAttribute != "mfa" ||
		len(rec.MfaAuthnContexts) != 2 || rec.MfaAttributeValues != nil || string(rec.EncryptedSamlCertificate) != "cert" ||
		rec.LastUsed != nil || !rec.CreatedAt.Equal(now) {
		t.Fatalf("got %+v", rec)
	}
	if byID, err := s.FindByID(ctx, inserted.ID(), pgtx.Primary); err != nil || byID == nil {
		t.Fatalf("FindByID = %v, %v", byID, err)
	}
	if unknown, err := s.FindByID(ctx, uuid.New(), pgtx.Primary); err != nil || unknown != nil {
		t.Fatalf("FindByID(unknown) = %v, %v", unknown, err)
	}

	t.Run("an org has one config", func(t *testing.T) {
		_, err := s.Insert(ctx, build(orgA, false))
		var appErr *errutil.Error
		if !errors.As(err, &appErr) || appErr.Status != http.StatusConflict ||
			appErr.Message != "A SAML configuration already exists for organization with ID '"+orgA.String()+"'." {
			t.Fatalf("got %v", err)
		}
	})

	t.Run("FindActiveByOrgID skips an inactive config", func(t *testing.T) {
		if _, err := s.Insert(ctx, build(orgB, false)); err != nil {
			t.Fatal(err)
		}
		if found, err := s.FindActiveByOrgID(ctx, orgB, pgtx.Primary); err != nil || found != nil {
			t.Fatalf("got %v, %v", found, err)
		}
		if found, err := s.FindActiveByOrgID(ctx, orgA, pgtx.Primary); err != nil || found == nil {
			t.Fatalf("got %v, %v", found, err)
		}
	})

	t.Run("SaveConfiguration keeps the last use unless the change reset it", func(t *testing.T) {
		config := mustFind(orgA)
		config.RecordUse(now)
		if err := s.SaveLastUsed(ctx, config); err != nil {
			t.Fatal(err)
		}
		config = mustFind(orgA)
		if _, err := config.Reconfigure(models.Patch{MfaSignalAttribute: models.NullableString{Set: true}}, false, true); err != nil {
			t.Fatal(err)
		}
		saved, err := s.SaveConfiguration(ctx, config)
		if err != nil || saved == nil || saved.Record().MfaSignalAttribute != nil || !saved.HasBeenUsed() {
			t.Fatalf("got %+v, %v", saved, err)
		}
		if _, err := config.Reconfigure(models.Patch{EncryptedSamlIssuer: []byte("new")}, true, true); err != nil {
			t.Fatal(err)
		}
		saved, err = s.SaveConfiguration(ctx, config)
		if err != nil || saved.HasBeenUsed() || string(saved.Record().EncryptedSamlIssuer) != "new" {
			t.Fatalf("got %+v, %v", saved, err)
		}
	})

	t.Run("Delete returns the config once", func(t *testing.T) {
		config := mustFind(orgA)
		if deleted, err := s.Delete(ctx, config.ID()); err != nil || deleted == nil {
			t.Fatalf("got %v, %v", deleted, err)
		}
		if again, err := s.Delete(ctx, config.ID()); err != nil || again != nil {
			t.Fatalf("second delete = %v, %v", again, err)
		}
		if saved, err := s.SaveConfiguration(ctx, config); err != nil || saved != nil {
			t.Fatalf("saving a deleted config = %v, %v", saved, err)
		}
	})
}
