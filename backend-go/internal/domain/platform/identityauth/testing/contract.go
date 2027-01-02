package identityauthtest

import (
	"errors"
	"net/http"
	"reflect"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/store"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/iputil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// NewPolicy is a valid token policy with one trusted IP.
func NewPolicy(t *testing.T) mi.AccessTokenPolicy {
	t.Helper()
	ips, err := mi.ParseTrustedIPs([]string{"10.0.0.0/8"}, true, mi.TrustedIPsSubjectAccessToken)
	if err != nil {
		t.Fatalf("ParseTrustedIPs: %v", err)
	}
	policy, err := mi.NewAccessTokenPolicy(mi.AccessTokenPolicyRecord{TTL: 60, MaxTTL: 120, NumUsesLimit: 3, TrustedIPs: ips})
	if err != nil {
		t.Fatalf("NewAccessTokenPolicy: %v", err)
	}
	return policy
}

func assertStatus(t *testing.T, err error, status int) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status {
		t.Fatalf("error = %v, want status %d", err, status)
	}
}

func assertPolicy(t *testing.T, got mi.AccessTokenPolicyRecord, ttl, maxTTL, uses int64, ips []iputil.TrustedIP) {
	t.Helper()
	if got.TTL != ttl || got.MaxTTL != maxTTL || got.NumUsesLimit != uses || !reflect.DeepEqual(got.TrustedIPs, ips) {
		t.Fatalf("policy = %+v, want trusted ips %+v", got, ips)
	}
}

// Fixture is what the contract needs to know about one auth method's config.
type Fixture[Model any] struct {
	// New is a valid config for the identity, built with NewPolicy.
	New func(t *testing.T, identityID string) *Model
	// Change edits one of the method's own settings and sets the policy's TTL to 30.
	Change func(t *testing.T, auth *Model)
	// Settings is the method's own settings in a comparable form.
	Settings func(auth *Model) any
	Base     func(auth *Model) mi.AuthMethodConfigRecord
}

// ChangedPolicy is the policy a Fixture.Change writes.
func ChangedPolicy(t *testing.T, current mi.AccessTokenPolicy) mi.AccessTokenPolicy {
	t.Helper()
	policy, err := current.Update(mi.AccessTokenPolicyChanges{TTL: ptr(int64(30))})
	if err != nil {
		t.Fatalf("policy update: %v", err)
	}
	return policy
}

// RunStoreContract is the behavior every auth method store has. newIdentity returns the ID of an
// identity without the method.
func RunStoreContract[Model any](t *testing.T, s store.Store[Model], fx Fixture[Model], newIdentity func(t *testing.T) string) {
	insert := func(t *testing.T) *Model {
		t.Helper()
		stored, err := s.Insert(t.Context(), fx.New(t, newIdentity(t)))
		if err != nil {
			t.Fatalf("Insert: %v", err)
		}
		return stored
	}
	identityOf := func(auth *Model) string { return fx.Base(auth).IdentityID }

	t.Run("insert returns the stored config with a version", func(t *testing.T) {
		auth := fx.New(t, newIdentity(t))
		stored, err := s.Insert(t.Context(), auth)
		if err != nil {
			t.Fatalf("Insert: %v", err)
		}
		base := fx.Base(stored)
		if base.ID != fx.Base(auth).ID || base.Version == "" || !reflect.DeepEqual(fx.Settings(stored), fx.Settings(auth)) {
			t.Fatalf("stored = %+v, want %+v", fx.Settings(stored), fx.Settings(auth))
		}
		assertPolicy(t, base.Policy, 60, 120, 3, fx.Base(auth).Policy.TrustedIPs)

		found, err := s.FindByIdentityID(t.Context(), identityOf(auth), pgtx.Primary)
		if err != nil || found == nil || fx.Base(found).Version != base.Version || !reflect.DeepEqual(fx.Settings(found), fx.Settings(auth)) {
			t.Fatalf("FindByIdentityID = %+v, %v", found, err)
		}
	})

	t.Run("an identity without the method, or an id that is not a UUID, finds nothing", func(t *testing.T) {
		for _, id := range []string{uuid.NewString(), "not-a-uuid"} {
			found, err := s.FindByIdentityID(t.Context(), id, pgtx.Primary)
			if err != nil || found != nil {
				t.Fatalf("FindByIdentityID(%s) = %+v, %v", id, found, err)
			}
			deleted, err := s.DeleteByIdentityID(t.Context(), id)
			if err != nil || deleted != nil {
				t.Fatalf("DeleteByIdentityID(%s) = %+v, %v", id, deleted, err)
			}
		}
	})

	t.Run("update writes the settings and moves the version", func(t *testing.T) {
		stored := insert(t)
		before, version := fx.Settings(stored), fx.Base(stored).Version
		fx.Change(t, stored)
		want := fx.Settings(stored)
		updated, err := s.Update(t.Context(), stored)
		if err != nil {
			t.Fatalf("Update: %v", err)
		}
		if reflect.DeepEqual(want, before) || !reflect.DeepEqual(fx.Settings(updated), want) ||
			fx.Base(updated).Policy.TTL != 30 || fx.Base(updated).Version == version {
			t.Fatalf("updated = %+v, want %+v", fx.Settings(updated), want)
		}
	})

	t.Run("update from a stale read is a conflict and leaves the row", func(t *testing.T) {
		stored := insert(t)
		stale, err := s.FindByIdentityID(t.Context(), identityOf(stored), pgtx.Primary)
		if err != nil {
			t.Fatalf("FindByIdentityID: %v", err)
		}
		first, err := s.Update(t.Context(), stored)
		if err != nil {
			t.Fatalf("first Update: %v", err)
		}
		fx.Change(t, stale)
		_, err = s.Update(t.Context(), stale)
		assertStatus(t, err, http.StatusConflict)
		found, _ := s.FindByIdentityID(t.Context(), identityOf(stored), pgtx.Primary) //nolint:errcheck // a failed read leaves found nil, which the check below reports
		if !reflect.DeepEqual(fx.Settings(found), fx.Settings(first)) || fx.Base(found).Policy.TTL != 60 {
			t.Fatalf("row changed by a refused update: %+v", fx.Settings(found))
		}
	})

	t.Run("update of a deleted config is not found", func(t *testing.T) {
		stored := insert(t)
		deleted, err := s.DeleteByIdentityID(t.Context(), identityOf(stored))
		if err != nil || deleted == nil || fx.Base(deleted).ID != fx.Base(stored).ID {
			t.Fatalf("DeleteByIdentityID = %+v, %v", deleted, err)
		}
		_, err = s.Update(t.Context(), stored)
		assertStatus(t, err, http.StatusNotFound)
	})
}

func ptr[T any](v T) *T { return &v }
