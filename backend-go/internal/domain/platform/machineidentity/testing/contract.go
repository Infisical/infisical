package machineidentitytest

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Stores are the stores one contract run exercises together: tokens and
// markers reference identities.
type Stores struct {
	Identities   store.IdentityStore
	AccessTokens store.AccessTokenStore
	Revocations  store.RevocationStore
}

func newIdentity(t *testing.T, s store.IdentityStore, orgID, name string) *models.Identity {
	t.Helper()
	identity, err := models.NewIdentity(models.NewIdentityInput{Name: name, OrgID: orgID}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Insert(t.Context(), identity); err != nil {
		t.Fatal(err)
	}
	stored, err := s.FindByIDOnPrimary(t.Context(), identity.ID())
	if err != nil || stored == nil {
		t.Fatalf("FindByIDOnPrimary after Insert: %+v %v", stored, err)
	}
	return stored
}

func names(identities []*models.Identity) []string {
	out := make([]string, len(identities))
	for i, identity := range identities {
		out[i] = identity.Name()
	}
	return out
}

func hasStatus(err error, status int) bool {
	var apiErr *errutil.Error
	return errors.As(err, &apiErr) && apiErr.Status == status
}

// RunStoreContract is the behaviour every machine identity store must have.
// newOrg returns the id of an organization identities can belong to (a real row
// for Postgres, any uuid for the fakes). The stores read the wall clock, so the
// fakes under test must too.
func RunStoreContract(t *testing.T, s Stores, newOrg func(t *testing.T) string) {
	t.Helper()
	ctx := t.Context()

	t.Run("list owned filters by org and name, and pages", func(t *testing.T) {
		orgID := newOrg(t)
		for _, name := range []string{"deploy-api", "deploy-web", "100%_literal"} {
			newIdentity(t, s.Identities, orgID, name)
		}
		newIdentity(t, s.Identities, newOrg(t), "deploy-elsewhere")

		all, total, err := s.Identities.ListOwned(ctx, store.OwnedFilter{OrgID: orgID})
		if err != nil || total != 3 || len(all) != 3 {
			t.Fatalf("ListOwned = %d of %d, %v, want 3 of 3", len(all), total, err)
		}
		matched, total, err := s.Identities.ListOwned(ctx, store.OwnedFilter{OrgID: orgID, Search: "DEPLOY", Limit: 1, Offset: 1})
		if err != nil || total != 2 || len(matched) != 1 {
			t.Fatalf("search page = %d of %d, %v, want 1 of 2", len(matched), total, err)
		}
		// A wildcard in the search is matched as itself.
		if _, total, _ := s.Identities.ListOwned(ctx, store.OwnedFilter{OrgID: orgID, Search: "%_"}); total != 1 {
			t.Errorf("literal wildcard search matched %d, want 1", total)
		}
		project := "not-a-project-of-these"
		if _, total, _ := s.Identities.ListOwned(ctx, store.OwnedFilter{OrgID: orgID, ProjectID: &project}); total != 0 {
			t.Errorf("project filter matched %d org identities, want 0", total)
		}
	})
	t.Run("search by name spans every org, orders by name, and pages", func(t *testing.T) {
		marker := uuid.NewString()[:8]
		for _, name := range []string{"b-" + marker, "a-" + marker, "c-" + marker + "%_"} {
			newIdentity(t, s.Identities, newOrg(t), name)
		}

		page, total, err := s.Identities.SearchByName(ctx, strings.ToUpper(marker), 1, 1)
		if err != nil || total != 3 || len(page) != 1 || page[0].Name() != "b-"+marker {
			t.Fatalf("SearchByName page = %v of %d, %v, want [b-%s] of 3", names(page), total, err, marker)
		}
		if _, total, _ := s.Identities.SearchByName(ctx, marker+"%_", 0, 10); total != 1 {
			t.Errorf("literal wildcard search matched %d, want 1", total)
		}
	})
	t.Run("identity: insert, find, update, delete", func(t *testing.T) {
		orgID := newOrg(t)
		identity := newIdentity(t, s.Identities, orgID, "ci-runner")
		if identity.Name() != "ci-runner" || identity.OrgID() != orgID || identity.Version() == "" || identity.IsDisabled() {
			t.Fatalf("stored identity: %+v", identity.Record())
		}
		other := newIdentity(t, s.Identities, orgID, "other")
		found, err := s.Identities.FindByIDs(ctx, []string{identity.ID(), other.ID(), uuid.NewString(), "not-a-uuid"})
		if err != nil || len(found) != 2 {
			t.Fatalf("FindByIDs: %d %v", len(found), err)
		}

		if err := identity.Rename("deployer", time.Now()); err != nil {
			t.Fatal(err)
		}
		identity.Disable(time.Now())
		if err := s.Identities.Update(ctx, identity); err != nil {
			t.Fatal(err)
		}
		saved, _ := s.Identities.FindByIDOnPrimary(ctx, identity.ID())
		if saved.Name() != "deployer" || !saved.IsDisabled() || saved.Version() == identity.Version() {
			t.Fatalf("after update: %+v", saved.Record())
		}

		deleted, err := s.Identities.DeleteByID(ctx, identity.ID())
		if err != nil || !deleted {
			t.Fatalf("DeleteByID: %v %v", deleted, err)
		}
		if again, _ := s.Identities.DeleteByID(ctx, identity.ID()); again {
			t.Fatal("second delete reported a deleted row")
		}
	})

	t.Run("identity: a save over a changed or deleted row is refused and changes nothing", func(t *testing.T) {
		identity := newIdentity(t, s.Identities, newOrg(t), "racer")
		stale, _ := s.Identities.FindByIDOnPrimary(ctx, identity.ID())
		identity.SetDeleteProtection(true, time.Now())
		if err := s.Identities.Update(ctx, identity); err != nil {
			t.Fatal(err)
		}
		stale.Disable(time.Now())
		if err := s.Identities.Update(ctx, stale); !hasStatus(err, 409) {
			t.Fatalf("stale update: want 409, got %v", err)
		}
		current, _ := s.Identities.FindByIDOnPrimary(ctx, identity.ID())
		if current.IsDisabled() || !current.HasDeleteProtection() {
			t.Fatalf("stale update changed the row: %+v", current.Record())
		}
		if _, err := s.Identities.DeleteByID(ctx, identity.ID()); err != nil {
			t.Fatal(err)
		}
		if err := s.Identities.Update(ctx, current); !hasStatus(err, 404) {
			t.Fatalf("update of a deleted row: want 404, got %v", err)
		}
	})

	t.Run("identity: missing rows are nil without error", func(t *testing.T) {
		for _, id := range []string{uuid.NewString(), "not-a-uuid"} {
			if got, err := s.Identities.FindByID(ctx, id); got != nil || err != nil {
				t.Fatalf("FindByID(%s): %+v %v", id, got, err)
			}
			if deleted, err := s.Identities.DeleteByID(ctx, id); deleted || err != nil {
				t.Fatalf("DeleteByID(%s): %v %v", id, deleted, err)
			}
		}
	})

	issue := func(t *testing.T, identityID string, method auth.IdentityAuthMethod, ttl int64, createdAt time.Time) *models.AccessToken {
		t.Helper()
		name := "token"
		token := models.IssueAccessToken(models.IssueAccessTokenInput{
			IdentityID: identityID, AuthMethod: method, TTL: ttl, MaxTTL: ttl, Name: &name,
		}, createdAt)
		if err := s.AccessTokens.Insert(ctx, token); err != nil {
			t.Fatal(err)
		}
		return token
	}

	t.Run("access token: insert, find, list, count", func(t *testing.T) {
		orgID := newOrg(t)
		identity := newIdentity(t, s.Identities, orgID, "tokens")
		now := time.Now()
		older := issue(t, identity.ID(), auth.IdentityAuthMethodToken, 3600, now.Add(-2*time.Minute))
		newer := issue(t, identity.ID(), auth.IdentityAuthMethodToken, 3600, now.Add(-time.Minute))
		expired := issue(t, identity.ID(), auth.IdentityAuthMethodToken, 60, now.Add(-time.Hour))
		issue(t, identity.ID(), auth.IdentityAuthMethodUniversal, 3600, now)

		joined, err := s.AccessTokens.FindByID(ctx, older.ID())
		if err != nil || joined == nil || joined.IdentityOrgID != orgID || joined.IdentityName != "tokens" || joined.Token.TTL() != 3600 {
			t.Fatalf("FindByID: %+v %v", joined, err)
		}
		if got, _ := s.AccessTokens.FindForAuthMethod(ctx, older.ID(), auth.IdentityAuthMethodUniversal, false); got != nil {
			t.Fatal("FindForAuthMethod returned a token of another auth method")
		}

		page, total, err := s.AccessTokens.ListForAuthMethod(ctx, identity.ID(), auth.IdentityAuthMethodToken, 0, 2)
		if err != nil || total != 3 || len(page) != 2 || page[0].ID() != newer.ID() || page[1].ID() != older.ID() {
			t.Fatalf("ListForAuthMethod: total=%d len=%d %v", total, len(page), err)
		}
		rest, _, _ := s.AccessTokens.ListForAuthMethod(ctx, identity.ID(), auth.IdentityAuthMethodToken, 2, 2)
		if len(rest) != 1 || rest[0].ID() != expired.ID() {
			t.Fatalf("second page: %d rows", len(rest))
		}

		live, err := s.AccessTokens.CountLiveForAuthMethod(ctx, identity.ID(), auth.IdentityAuthMethodToken)
		if err != nil || live != 2 {
			t.Fatalf("CountLiveForAuthMethod = %d %v, want 2 (one is past its max TTL)", live, err)
		}
	})

	t.Run("access token: rename, revoke, stale save", func(t *testing.T) {
		identity := newIdentity(t, s.Identities, newOrg(t), "rename")
		issued := issue(t, identity.ID(), auth.IdentityAuthMethodToken, 3600, time.Now())
		token, _ := s.AccessTokens.FindForAuthMethod(ctx, issued.ID(), auth.IdentityAuthMethodToken, true)
		stale, _ := s.AccessTokens.FindForAuthMethod(ctx, issued.ID(), auth.IdentityAuthMethodToken, true)

		renamed := "renamed"
		token.Rename(&renamed, time.Now())
		saved, err := s.AccessTokens.Update(ctx, token)
		if err != nil || saved.Name() == nil || *saved.Name() != "renamed" || saved.Version() == token.Version() {
			t.Fatalf("Update: %+v %v", saved, err)
		}
		stale.Revoke(time.Now())
		if _, err := s.AccessTokens.Update(ctx, stale); !hasStatus(err, 409) {
			t.Fatalf("stale update: want 409, got %v", err)
		}
		if current, _ := s.AccessTokens.FindForAuthMethod(ctx, issued.ID(), auth.IdentityAuthMethodToken, true); current == nil {
			t.Fatal("stale update revoked the token")
		}

		revoked, err := s.AccessTokens.Revoke(ctx, issued.ID())
		if err != nil || revoked == nil || !revoked.IsRevoked() {
			t.Fatalf("Revoke: %+v %v", revoked, err)
		}
		if active, _ := s.AccessTokens.FindForAuthMethod(ctx, issued.ID(), auth.IdentityAuthMethodToken, true); active != nil {
			t.Fatal("a revoked token was found as active")
		}
		if any, _ := s.AccessTokens.FindForAuthMethod(ctx, issued.ID(), auth.IdentityAuthMethodToken, false); any == nil {
			t.Fatal("a revoked token must still be found when revoked ones are included")
		}
		if got, err := s.AccessTokens.Revoke(ctx, uuid.NewString()); got != nil || err != nil {
			t.Fatalf("Revoke of a missing token: %+v %v", got, err)
		}
	})

	t.Run("access token: delete for auth method and prune", func(t *testing.T) {
		identity := newIdentity(t, s.Identities, newOrg(t), "prune")
		now := time.Now()
		live := issue(t, identity.ID(), auth.IdentityAuthMethodToken, 3600, now)
		expired := issue(t, identity.ID(), auth.IdentityAuthMethodToken, 60, now.Add(-time.Hour))
		revoked := issue(t, identity.ID(), auth.IdentityAuthMethodToken, 3600, now)
		if _, err := s.AccessTokens.Revoke(ctx, revoked.ID()); err != nil {
			t.Fatal(err)
		}
		universal := issue(t, identity.ID(), auth.IdentityAuthMethodUniversal, 3600, now)

		if _, err := s.AccessTokens.DeleteExpiredBatch(ctx, now, 1000); err != nil {
			t.Fatal(err)
		}
		for _, gone := range []*models.AccessToken{expired, revoked} {
			if got, _ := s.AccessTokens.FindByID(ctx, gone.ID()); got != nil {
				t.Fatalf("token %s survived the prune", gone.ID())
			}
		}
		if got, _ := s.AccessTokens.FindByID(ctx, live.ID()); got == nil {
			t.Fatal("the live token was pruned")
		}

		deleted, err := s.AccessTokens.DeleteForAuthMethod(ctx, identity.ID(), auth.IdentityAuthMethodToken)
		if err != nil || deleted != 1 {
			t.Fatalf("DeleteForAuthMethod = %d %v, want 1", deleted, err)
		}
		if got, _ := s.AccessTokens.FindByID(ctx, universal.ID()); got == nil {
			t.Fatal("DeleteForAuthMethod deleted a token of another auth method")
		}
	})

	t.Run("revocation: markers match by token, identity and scope until they expire", func(t *testing.T) {
		identity := newIdentity(t, s.Identities, newOrg(t), "revoked")
		other := newIdentity(t, s.Identities, newOrg(t), "bystander")
		now := time.Now()
		tokenID, clientSecretID := uuid.NewString(), uuid.NewString()
		find := func(tokenID string, scopes ...string) int {
			t.Helper()
			found, err := s.Revocations.FindActiveForToken(ctx, tokenID, identity.ID(), scopes)
			if err != nil {
				t.Fatal(err)
			}
			return len(found)
		}
		insert := func(marker *models.RevocationMarker) {
			t.Helper()
			if err := s.Revocations.Insert(ctx, marker); err != nil {
				t.Fatal(err)
			}
		}

		if n := find(tokenID, clientSecretID); n != 0 {
			t.Fatalf("found %d markers before any was written", n)
		}
		insert(models.NewTokenRevocation(tokenID, identity.ID(), now.Add(time.Hour), now))
		insert(models.NewTokenRevocation(tokenID, identity.ID(), now.Add(2*time.Hour), now))
		if n := find(tokenID); n != 1 {
			t.Fatalf("a marker written twice for one token matched %d times", n)
		}
		if n := find(uuid.NewString()); n != 0 {
			t.Fatal("a per-token marker matched another token")
		}
		insert(models.NewScopedRevocation(identity.ID(), clientSecretID, 3600, now))
		insert(models.NewDisabledIdentityRevocation(identity.ID(), 3600, now))
		if n := find(tokenID, clientSecretID, models.IdentityDisabledScope); n != 3 {
			t.Fatalf("token + two scoped markers matched %d", n)
		}
		insert(models.NewIdentityRevocation(identity.ID(), 3600, now))
		if n := find(uuid.NewString()); n != 1 {
			t.Fatalf("identity-wide marker matched %d", n)
		}
		found, _ := s.Revocations.FindActiveForToken(ctx, tokenID, other.ID(), []string{clientSecretID})
		if len(found) != 0 {
			t.Fatal("markers matched another identity")
		}

		if err := s.Revocations.DeleteByScope(ctx, identity.ID(), models.IdentityDisabledScope); err != nil {
			t.Fatal(err)
		}
		if n := find(uuid.NewString(), clientSecretID, models.IdentityDisabledScope); n != 2 {
			t.Fatalf("after DeleteByScope: %d, want the identity-wide and client secret markers", n)
		}

		expiredToken := uuid.NewString()
		insert(models.NewTokenRevocation(expiredToken, other.ID(), now.Add(-time.Minute), now.Add(-time.Hour)))
		if found, _ := s.Revocations.FindActiveForToken(ctx, expiredToken, other.ID(), nil); len(found) != 0 {
			t.Fatal("an expired marker still matched")
		}
		if deleted, err := s.Revocations.DeleteExpiredBatch(ctx, 1000); err != nil || deleted < 1 {
			t.Fatalf("DeleteExpiredBatch = %d %v", deleted, err)
		}
		if n := find(tokenID, clientSecretID); n != 3 {
			t.Fatalf("the prune deleted live markers: %d left", n)
		}
	})
}
