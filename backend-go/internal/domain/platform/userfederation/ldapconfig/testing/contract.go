package ldapconfigtest

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RunStoreContract is the behavior the Postgres store and the fake share. orgA and orgB exist and
// have no LDAP config; groupA and groupB are groups of orgA.
func RunStoreContract(t *testing.T, s store.Store, orgA, orgB, groupA, groupB uuid.UUID) {
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Millisecond)
	build := func(orgID uuid.UUID, isActive bool) *models.Config {
		config, err := models.New(orgID, models.Settings{
			IsActive: isActive, URL: "ldaps://ldap.example.com", SearchBase: "dc=example,dc=com",
			EncryptedLdapBindDN: []byte("dn"), EncryptedLdapBindPass: []byte("pass"),
		}, now)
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
	if rec.ID != inserted.ID() || rec.URL != "ldaps://ldap.example.com" || rec.SearchBase != "dc=example,dc=com" ||
		rec.SearchFilter != "" || rec.GroupSearchBase != "" || rec.UniqueUserAttribute != "" || !rec.IsActive ||
		string(rec.EncryptedLdapBindDN) != "dn" || string(rec.EncryptedLdapBindPass) != "pass" ||
		rec.EncryptedLdapCaCertificate != nil || rec.EncryptedLdapClientCertificate != nil ||
		rec.LastUsed != nil || !rec.CreatedAt.Equal(now) {
		t.Fatalf("got %+v", rec)
	}

	t.Run("an org has one config", func(t *testing.T) {
		_, err := s.Insert(ctx, build(orgA, false))
		var appErr *errutil.Error
		if !errors.As(err, &appErr) || appErr.Status != http.StatusConflict ||
			appErr.Message != "An LDAP configuration already exists for organization with ID '"+orgA.String()+"'." {
			t.Fatalf("got %v", err)
		}
	})

	t.Run("finds by org, by activity and by id within an org", func(t *testing.T) {
		if _, err := s.Insert(ctx, build(orgB, false)); err != nil {
			t.Fatal(err)
		}
		if found, err := s.FindActiveByOrgID(ctx, orgB, pgtx.Primary); err != nil || found != nil {
			t.Fatalf("got %v, %v", found, err)
		}
		if found, err := s.FindActiveByOrgID(ctx, orgA, pgtx.Primary); err != nil || found == nil {
			t.Fatalf("got %v, %v", found, err)
		}
		if found, err := s.FindInOrg(ctx, inserted.ID(), orgA, pgtx.Primary); err != nil || found == nil {
			t.Fatalf("got %v, %v", found, err)
		}
		if found, err := s.FindInOrg(ctx, inserted.ID(), orgB, pgtx.Primary); err != nil || found != nil {
			t.Fatalf("found another org's config: %v, %v", found, err)
		}
		active, err := s.ListActiveOrgIDs(ctx, []uuid.UUID{orgA, orgB, uuid.New()}, pgtx.Primary)
		if err != nil || len(active) != 1 || active[0] != orgA {
			t.Fatalf("got %v, %v", active, err)
		}
		if active, err := s.ListActiveOrgIDs(ctx, nil, pgtx.Primary); err != nil || len(active) != 0 {
			t.Fatalf("got %v, %v", active, err)
		}
	})

	t.Run("SaveConfiguration keeps the last use unless the change reset it", func(t *testing.T) {
		config := mustFind(orgA)
		config.RecordUse(now)
		if err := s.SaveLastUsed(ctx, config); err != nil {
			t.Fatal(err)
		}
		config = mustFind(orgA)
		groupBase := "ou=groups,dc=example,dc=com"
		if _, err := config.Reconfigure(models.Patch{
			GroupSearchBase:                   &groupBase,
			EncryptedLdapClientCertificate:    models.Certificate{Set: true, Value: []byte("cert")},
			EncryptedLdapClientKeyCertificate: models.Certificate{Set: true, Value: []byte("key")},
		}, false); err != nil {
			t.Fatal(err)
		}
		saved, err := s.SaveConfiguration(ctx, config)
		if err != nil || saved == nil || saved.Record().GroupSearchBase != groupBase ||
			string(saved.Record().EncryptedLdapClientKeyCertificate) != "key" || !saved.HasBeenUsed() {
			t.Fatalf("got %+v, %v", saved, err)
		}
		url := "ldaps://other.example.com"
		if _, err := config.Reconfigure(models.Patch{
			URL:                               &url,
			EncryptedLdapClientCertificate:    models.Certificate{Set: true},
			EncryptedLdapClientKeyCertificate: models.Certificate{Set: true},
		}, false); err != nil {
			t.Fatal(err)
		}
		saved, err = s.SaveConfiguration(ctx, config)
		if err != nil || saved.HasBeenUsed() || saved.Record().URL != url || saved.Record().EncryptedLdapClientCertificate != nil {
			t.Fatalf("got %+v, %v", saved, err)
		}
	})

	t.Run("group maps", func(t *testing.T) {
		configID := inserted.ID()
		admins, err := s.InsertGroupMap(ctx, models.NewGroupMap(configID, "Admins", groupA))
		if err != nil || admins == nil || admins.LdapGroupCN != "Admins" || admins.GroupID != groupA {
			t.Fatalf("got %+v, %v", admins, err)
		}
		if again, err := s.InsertGroupMap(ctx, models.NewGroupMap(configID, "Admins", groupA)); err != nil || again != nil {
			t.Fatalf("a duplicate map = %+v, %v", again, err)
		}
		if _, err := s.InsertGroupMap(ctx, models.NewGroupMap(configID, "Admins", groupB)); err != nil {
			t.Fatal(err)
		}
		listed, err := s.ListGroupMaps(ctx, configID, pgtx.Primary)
		if err != nil || len(listed) != 2 {
			t.Fatalf("got %v, %v", listed, err)
		}
		if count, err := s.CountGroupMaps(ctx, configID, pgtx.Primary); err != nil || count != 2 {
			t.Fatalf("got %d, %v", count, err)
		}
		if other, err := s.ListGroupMaps(ctx, uuid.New(), pgtx.Primary); err != nil || len(other) != 0 {
			t.Fatalf("got %v, %v", other, err)
		}
		if deleted, err := s.DeleteGroupMap(ctx, uuid.New(), admins.ID); err != nil || deleted != nil {
			t.Fatalf("deleted a map through another config: %v, %v", deleted, err)
		}
		if deleted, err := s.DeleteGroupMap(ctx, configID, admins.ID); err != nil || deleted == nil || deleted.ID != admins.ID {
			t.Fatalf("got %v, %v", deleted, err)
		}
		if again, err := s.DeleteGroupMap(ctx, configID, admins.ID); err != nil || again != nil {
			t.Fatalf("second delete = %v, %v", again, err)
		}
	})

	t.Run("Delete returns the config once and takes its group maps", func(t *testing.T) {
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
		if count, err := s.CountGroupMaps(ctx, config.ID(), pgtx.Primary); err != nil || count != 0 {
			t.Fatalf("group maps outlived their config: %d, %v", count, err)
		}
	})
}
