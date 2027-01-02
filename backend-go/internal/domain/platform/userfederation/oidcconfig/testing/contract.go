package oidcconfigtest

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RunStoreContract is the behavior the Postgres store and the fake share. orgA and orgB exist and
// have no OIDC config.
func RunStoreContract(t *testing.T, s store.Store, orgA, orgB uuid.UUID) {
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Millisecond)
	discovery := "https://idp.example.com"
	build := func(orgID uuid.UUID, isActive bool) *models.Config {
		return models.New(orgID, models.Settings{
			ConfigurationType: models.ConfigurationDiscoveryURL, DiscoveryURL: &discovery, IsActive: isActive,
			MfaAmrValues: []string{"mfa"}, AdditionalScopes: []string{"groups"},
			EncryptedOidcClientID: []byte("id"), EncryptedOidcClientSecret: []byte("secret"),
		}, now)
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
	if rec.ID != inserted.ID() || rec.ConfigurationType != models.ConfigurationDiscoveryURL || *rec.DiscoveryURL != discovery ||
		rec.Issuer != nil || !rec.IsActive || rec.JwtSignatureAlgorithm != "RS256" || rec.MfaClaimName != "amr" ||
		rec.GroupsClaimName != "groups" || len(rec.MfaAmrValues) != 1 || len(rec.AdditionalScopes) != 1 ||
		string(rec.EncryptedOidcClientSecret) != "secret" || rec.LastUsed != nil || !rec.CreatedAt.Equal(now) {
		t.Fatalf("got %+v", rec)
	}

	t.Run("an org has one config", func(t *testing.T) {
		_, err := s.Insert(ctx, build(orgA, false))
		var appErr *errutil.Error
		if !errors.As(err, &appErr) || appErr.Status != http.StatusConflict ||
			appErr.Message != "An OIDC configuration already exists for organization with ID '"+orgA.String()+"'." {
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
		claim := "roles"
		config.Reconfigure(models.Patch{GroupsClaimName: &claim, MfaAmrValues: models.NullableStrings{Set: true}}, false)
		saved, err := s.SaveConfiguration(ctx, config)
		if err != nil || saved == nil || saved.GroupsClaim() != "roles" || saved.Record().MfaAmrValues != nil || !saved.HasBeenUsed() {
			t.Fatalf("got %+v, %v", saved, err)
		}
		issuer := "https://issuer.example.com"
		config.Reconfigure(models.Patch{Issuer: &issuer}, false)
		saved, err = s.SaveConfiguration(ctx, config)
		if err != nil || saved.HasBeenUsed() || *saved.Record().Issuer != issuer {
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
