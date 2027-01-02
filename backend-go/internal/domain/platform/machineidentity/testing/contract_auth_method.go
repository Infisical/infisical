package machineidentitytest

import (
	"github.com/infisical/api/internal/platform/auth"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/iputil"
)

// AuthMethodStores are the auth method stores one contract run exercises
// together: configs reference identities and client secrets reference a config.
type AuthMethodStores struct {
	Identities     store.IdentityStore
	TokenAuths     store.TokenAuthStore
	UniversalAuths store.UniversalAuthStore
	ClientSecrets  store.ClientSecretStore
}

func testPolicy(t *testing.T, ips ...iputil.TrustedIP) models.AccessTokenPolicy {
	t.Helper()
	policy, err := models.NewAccessTokenPolicy(models.AccessTokenPolicyRecord{TTL: 600, MaxTTL: 3600, NumUsesLimit: 5, TrustedIPs: ips})
	if err != nil {
		t.Fatal(err)
	}
	return policy
}

func newClientSecret(t *testing.T, s store.ClientSecretStore, in models.GenerateClientSecretInput, createdAt time.Time) (*models.ClientSecret, string) {
	t.Helper()
	in.SaltRounds = 4
	secret, plain, err := models.GenerateClientSecret(in, createdAt)
	if err != nil {
		t.Fatal(err)
	}
	stored, err := s.Insert(t.Context(), secret)
	if err != nil || stored == nil {
		t.Fatalf("Insert client secret: %+v %v", stored, err)
	}
	return stored, plain
}

// RunAuthMethodStoreContract is the behaviour the Token Auth, Universal Auth
// and client secret stores must have. newOrg is as in RunStoreContract.
func RunAuthMethodStoreContract(t *testing.T, s AuthMethodStores, newOrg func(t *testing.T) string) {
	t.Helper()
	ctx := t.Context()
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	anyIPv4 := iputil.TrustedIP{IPAddress: "10.0.0.0", Type: iputil.IPv4, Prefix: new(8)}

	t.Run("identity: auth methods are listed in API order", func(t *testing.T) {
		identity := newIdentity(t, s.Identities, newOrg(t), "listed-methods")
		methods, err := s.Identities.ListAuthMethods(ctx, identity.ID())
		if err != nil || len(methods) != 0 {
			t.Fatalf("ListAuthMethods before any method: %v %v", methods, err)
		}
		if _, err := s.TokenAuths.Insert(ctx, models.NewTokenAuth(identity.ID(), testPolicy(t, anyIPv4), time.Now())); err != nil {
			t.Fatal(err)
		}
		universalAuth := models.NewUniversalAuth(identity.ID(), testPolicy(t, anyIPv4), nil, models.LockoutPolicyRecord{}, time.Now())
		if _, err := s.UniversalAuths.Insert(ctx, universalAuth); err != nil {
			t.Fatal(err)
		}
		methods, err = s.Identities.ListAuthMethods(ctx, identity.ID())
		if err != nil || !slices.Equal(methods, []auth.IdentityAuthMethod{auth.IdentityAuthMethodUniversal, auth.IdentityAuthMethodToken}) {
			t.Fatalf("ListAuthMethods: %v %v", methods, err)
		}
		if methods, err := s.Identities.ListAuthMethods(ctx, "not-a-uuid"); err != nil || len(methods) != 0 {
			t.Fatalf("ListAuthMethods of a malformed id: %v %v", methods, err)
		}
	})

	t.Run("token auth: insert, find, update, delete", func(t *testing.T) {
		identity := newIdentity(t, s.Identities, newOrg(t), "token-auth")
		stored, err := s.TokenAuths.Insert(ctx, models.NewTokenAuth(identity.ID(), testPolicy(t, anyIPv4), time.Now()))
		if err != nil || stored == nil || stored.Version() == "" {
			t.Fatalf("Insert: %+v %v", stored, err)
		}
		found, err := s.TokenAuths.FindByIdentityIDOnPrimary(ctx, identity.ID())
		if err != nil || found == nil {
			t.Fatalf("FindByIdentityIDOnPrimary: %+v %v", found, err)
		}
		policy := found.Policy()
		if policy.TTL() != 600 || policy.MaxTTL() != 3600 || policy.NumUsesLimit() != 5 || policy.Period() != 0 ||
			len(policy.TrustedIPs()) != 1 || policy.TrustedIPs()[0].IPAddress != "10.0.0.0" || *policy.TrustedIPs()[0].Prefix != 8 {
			t.Fatalf("stored policy: %+v", policy.Record())
		}
		ips, ok, err := s.TokenAuths.FindTrustedIPs(ctx, identity.ID())
		if err != nil || !ok || len(ips) != 1 {
			t.Fatalf("FindTrustedIPs: %+v %v %v", ips, ok, err)
		}

		changed, err := models.NewAccessTokenPolicy(models.AccessTokenPolicyRecord{TTL: 60, MaxTTL: 120})
		if err != nil {
			t.Fatal(err)
		}
		found.ChangePolicy(changed)
		updated, err := s.TokenAuths.Update(ctx, found)
		if err != nil || updated == nil || updated.Policy().TTL() != 60 || len(updated.Policy().TrustedIPs()) != 0 {
			t.Fatalf("Update: %+v %v", updated, err)
		}
		if updated.Version() == found.Version() {
			t.Fatal("Update kept the version")
		}

		if _, err := s.TokenAuths.Update(ctx, found); !hasStatus(err, http.StatusConflict) {
			t.Fatalf("stale Update: %v", err)
		}
		after, _ := s.TokenAuths.FindByIdentityIDOnPrimary(ctx, identity.ID())
		if after.Policy().TTL() != 60 {
			t.Fatalf("stale Update changed the row: %+v", after.Record())
		}

		deleted, err := s.TokenAuths.DeleteByIdentityID(ctx, identity.ID())
		if err != nil || deleted == nil || deleted.ID() != stored.ID() {
			t.Fatalf("DeleteByIdentityID: %+v %v", deleted, err)
		}
		if _, err := s.TokenAuths.Update(ctx, updated); !hasStatus(err, http.StatusNotFound) {
			t.Fatalf("Update of a deleted config: %v", err)
		}
	})

	t.Run("token auth: missing rows are nil without error", func(t *testing.T) {
		for _, id := range []string{uuid.NewString(), "not-a-uuid"} {
			if found, err := s.TokenAuths.FindByIdentityID(ctx, id); found != nil || err != nil {
				t.Fatalf("FindByIdentityID(%q): %+v %v", id, found, err)
			}
			if deleted, err := s.TokenAuths.DeleteByIdentityID(ctx, id); deleted != nil || err != nil {
				t.Fatalf("DeleteByIdentityID(%q): %+v %v", id, deleted, err)
			}
			if ips, ok, err := s.TokenAuths.FindTrustedIPs(ctx, id); ips != nil || ok || err != nil {
				t.Fatalf("FindTrustedIPs(%q): %+v %v %v", id, ips, ok, err)
			}
		}
	})

	newUniversalAuth := func(t *testing.T, name string) *models.UniversalAuth {
		t.Helper()
		identity := newIdentity(t, s.Identities, newOrg(t), name)
		lockout := models.LockoutPolicyRecord{Enabled: true, Threshold: 3, DurationSeconds: 300, CounterResetSeconds: 30}
		stored, err := s.UniversalAuths.Insert(ctx, models.NewUniversalAuth(identity.ID(), testPolicy(t), []iputil.TrustedIP{anyIPv4}, lockout, time.Now()))
		if err != nil || stored == nil || stored.Version() == "" || stored.ClientID() == "" {
			t.Fatalf("Insert: %+v %v", stored, err)
		}
		return stored
	}

	t.Run("universal auth: insert, find by identity and client id, update, delete", func(t *testing.T) {
		stored := newUniversalAuth(t, "universal-auth")
		byClient, err := s.UniversalAuths.FindByClientID(ctx, stored.ClientID())
		if err != nil || byClient == nil || byClient.ID() != stored.ID() {
			t.Fatalf("FindByClientID: %+v %v", byClient, err)
		}
		found, err := s.UniversalAuths.FindByIdentityIDOnPrimary(ctx, stored.IdentityID())
		if err != nil || found == nil {
			t.Fatalf("FindByIdentityIDOnPrimary: %+v %v", found, err)
		}
		r := found.Record()
		if len(r.ClientSecretTrustedIPs) != 1 || !r.Lockout.Enabled || r.Lockout.Threshold != 3 || r.Lockout.DurationSeconds != 300 || r.Lockout.CounterResetSeconds != 30 {
			t.Fatalf("stored config: %+v", r)
		}

		found.Reconfigure(models.UniversalAuthChanges{LockoutEnabled: new(false), LockoutThreshold: new(int64(9)), ClientSecretTrustedIPs: &[]iputil.TrustedIP{}}, testPolicy(t, anyIPv4))
		updated, err := s.UniversalAuths.Update(ctx, found)
		if err != nil || updated == nil {
			t.Fatalf("Update: %+v %v", updated, err)
		}
		ur := updated.Record()
		if ur.Lockout.Enabled || ur.Lockout.Threshold != 9 || len(ur.ClientSecretTrustedIPs) != 0 || len(ur.Policy.TrustedIPs) != 1 || ur.ClientID != stored.ClientID() {
			t.Fatalf("updated config: %+v", ur)
		}
		if _, err := s.UniversalAuths.Update(ctx, found); !hasStatus(err, http.StatusConflict) {
			t.Fatalf("stale Update: %v", err)
		}
		ips, ok, err := s.UniversalAuths.FindTrustedIPs(ctx, stored.IdentityID())
		if err != nil || !ok || len(ips) != 1 {
			t.Fatalf("FindTrustedIPs: %+v %v %v", ips, ok, err)
		}

		deleted, err := s.UniversalAuths.DeleteByIdentityID(ctx, stored.IdentityID())
		if err != nil || deleted == nil || deleted.ID() != stored.ID() {
			t.Fatalf("DeleteByIdentityID: %+v %v", deleted, err)
		}
		if _, err := s.UniversalAuths.Update(ctx, updated); !hasStatus(err, http.StatusNotFound) {
			t.Fatalf("Update of a deleted config: %v", err)
		}
		if found, err := s.UniversalAuths.FindByClientID(ctx, stored.ClientID()); found != nil || err != nil {
			t.Fatalf("FindByClientID after delete: %+v %v", found, err)
		}
	})

	t.Run("universal auth: missing rows are nil without error", func(t *testing.T) {
		for _, id := range []string{uuid.NewString(), "not-a-uuid"} {
			if found, err := s.UniversalAuths.FindByIdentityID(ctx, id); found != nil || err != nil {
				t.Fatalf("FindByIdentityID(%q): %+v %v", id, found, err)
			}
			if found, err := s.UniversalAuths.FindByClientID(ctx, id); found != nil || err != nil {
				t.Fatalf("FindByClientID(%q): %+v %v", id, found, err)
			}
			if deleted, err := s.UniversalAuths.DeleteByIdentityID(ctx, id); deleted != nil || err != nil {
				t.Fatalf("DeleteByIdentityID(%q): %+v %v", id, deleted, err)
			}
		}
	})

	t.Run("client secret: insert, find, list, record use, revoke", func(t *testing.T) {
		ua := newUniversalAuth(t, "client-secrets")
		other := newUniversalAuth(t, "other-client-secrets")
		secret, plain := newClientSecret(t, s.ClientSecrets, models.GenerateClientSecretInput{UniversalAuthID: ua.ID(), Description: "ci"}, time.Now())
		second, _ := newClientSecret(t, s.ClientSecrets, models.GenerateClientSecretInput{UniversalAuthID: ua.ID()}, time.Now())
		newClientSecret(t, s.ClientSecrets, models.GenerateClientSecretInput{UniversalAuthID: other.ID()}, time.Now())

		found, err := s.ClientSecrets.FindByID(ctx, secret.ID(), ua.ID(), true)
		if err != nil || found == nil || found.Record().Description != "ci" {
			t.Fatalf("FindByID: %+v %v", found, err)
		}
		if ok, err := found.Matches(plain); err != nil || !ok {
			t.Fatalf("stored hash does not match the secret: %v %v", ok, err)
		}
		if wrongOwner, err := s.ClientSecrets.FindByID(ctx, secret.ID(), other.ID(), true); wrongOwner != nil || err != nil {
			t.Fatalf("FindByID under another config: %+v %v", wrongOwner, err)
		}
		if missing, err := s.ClientSecrets.FindByID(ctx, "not-a-uuid", ua.ID(), true); missing != nil || err != nil {
			t.Fatalf("FindByID(not-a-uuid): %+v %v", missing, err)
		}

		all, err := s.ClientSecrets.ListActive(ctx, ua.ID(), nil, true)
		if err != nil || len(all) != 2 {
			t.Fatalf("ListActive: %d %v", len(all), err)
		}
		prefix := models.ClientSecretPrefixOf(plain)
		byPrefix, err := s.ClientSecrets.ListActive(ctx, ua.ID(), &prefix, true)
		if err != nil || len(byPrefix) == 0 || byPrefix[0].Record().Prefix != prefix {
			t.Fatalf("ListActive by prefix: %+v %v", byPrefix, err)
		}

		usedAt := time.Now().UTC().Truncate(time.Millisecond)
		if err := s.ClientSecrets.RecordUse(ctx, secret.ID(), usedAt); err != nil {
			t.Fatal(err)
		}
		used, _ := s.ClientSecrets.FindByID(ctx, secret.ID(), ua.ID(), true)
		if used.Record().NumUses != 1 || used.Record().LastUsedAt == nil || !used.Record().LastUsedAt.Equal(usedAt) {
			t.Fatalf("after RecordUse: %+v", used.Record())
		}

		second.Revoke()
		revoked, err := s.ClientSecrets.Update(ctx, second)
		if err != nil || revoked == nil || !revoked.IsRevoked() {
			t.Fatalf("Update: %+v %v", revoked, err)
		}
		active, _ := s.ClientSecrets.ListActive(ctx, ua.ID(), nil, true)
		if len(active) != 1 || active[0].ID() != secret.ID() {
			t.Fatalf("ListActive after revoke: %d", len(active))
		}
	})

	t.Run("client secret: live count and prune skip what is still usable", func(t *testing.T) {
		ua := newUniversalAuth(t, "client-secret-prune")
		live, _ := newClientSecret(t, s.ClientSecrets, models.GenerateClientSecretInput{UniversalAuthID: ua.ID(), NumUsesLimit: 2, TTLSeconds: 3600}, time.Now())
		usedUp, _ := newClientSecret(t, s.ClientSecrets, models.GenerateClientSecretInput{UniversalAuthID: ua.ID(), NumUsesLimit: 1}, time.Now())
		if err := s.ClientSecrets.RecordUse(ctx, usedUp.ID(), time.Now()); err != nil {
			t.Fatal(err)
		}
		revoked, _ := newClientSecret(t, s.ClientSecrets, models.GenerateClientSecretInput{UniversalAuthID: ua.ID()}, time.Now())
		revoked.Revoke()
		if _, err := s.ClientSecrets.Update(ctx, revoked); err != nil {
			t.Fatal(err)
		}

		count, err := s.ClientSecrets.CountLive(ctx, ua.ID(), true)
		if err != nil || count != 1 {
			t.Fatalf("CountLive: %d %v", count, err)
		}
		deleted, err := s.ClientSecrets.DeleteExpiredBatch(ctx, 1000)
		if err != nil || deleted < 2 {
			t.Fatalf("DeleteExpiredBatch: %d %v", deleted, err)
		}
		for _, gone := range []*models.ClientSecret{usedUp, revoked} {
			if found, _ := s.ClientSecrets.FindByID(ctx, gone.ID(), ua.ID(), true); found != nil {
				t.Fatalf("pruned secret still stored: %+v", found.Record())
			}
		}
		if kept, _ := s.ClientSecrets.FindByID(ctx, live.ID(), ua.ID(), true); kept == nil {
			t.Fatal("prune deleted a live secret")
		}
	})

	t.Run("client secret: deleting the config deletes its secrets", func(t *testing.T) {
		ua := newUniversalAuth(t, "client-secret-cascade")
		secret, _ := newClientSecret(t, s.ClientSecrets, models.GenerateClientSecretInput{UniversalAuthID: ua.ID()}, time.Now())
		if _, err := s.UniversalAuths.DeleteByIdentityID(ctx, ua.IdentityID()); err != nil {
			t.Fatal(err)
		}
		if found, err := s.ClientSecrets.FindByID(ctx, secret.ID(), ua.ID(), true); found != nil || err != nil {
			t.Fatalf("secret outlived its config: %+v %v", found, err)
		}
	})
}
