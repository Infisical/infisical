package identityauthtest

import (
	"errors"
	"net/http"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/store"
	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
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
	policy, err := mi.NewAccessTokenPolicy(mi.PolicyRecord{TTL: 60, MaxTTL: 120, NumUsesLimit: 3, TrustedIPs: ips})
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

func assertPolicy(t *testing.T, got mi.PolicyRecord, ttl, maxTTL, uses int64, ips []iputil.TrustedIP) {
	t.Helper()
	if got.TTL != ttl || got.MaxTTL != maxTTL || got.NumUsesLimit != uses || !reflect.DeepEqual(got.TrustedIPs, ips) {
		t.Fatalf("policy = %+v, want trusted ips %+v", got, ips)
	}
}

// RunAWSStoreContract is the behavior every store.AWSStore has. newIdentity returns the ID of an
// identity with no AWS Auth.
func RunAWSStoreContract(t *testing.T, s store.AWSStore, newIdentity func(t *testing.T) uuid.UUID) {
	newAuth := func(t *testing.T) *models.AWSAuth {
		t.Helper()
		auth, err := models.NewAWSAuth(newIdentity(t), NewPolicy(t), models.AWSSettings{
			STSEndpoint: "https://sts.amazonaws.com/", AllowedAccountIDs: "123456789012",
		}, time.Now())
		if err != nil {
			t.Fatalf("NewAWSAuth: %v", err)
		}
		return auth
	}

	t.Run("insert returns the stored config with a version", func(t *testing.T) {
		auth := newAuth(t)
		stored, err := s.Insert(t.Context(), auth)
		if err != nil {
			t.Fatalf("Insert: %v", err)
		}
		rec := stored.Record()
		if rec.ID != auth.ID() || rec.Version == "" || rec.Type != "iam" || rec.AllowedAccountIDs != "123456789012" ||
			rec.STSEndpoint != "https://sts.amazonaws.com/" || rec.AllowedPrincipalARNs != "" {
			t.Fatalf("stored = %+v", rec)
		}
		assertPolicy(t, rec.Policy, 60, 120, 3, auth.Record().Policy.TrustedIPs)

		found, err := s.FindByIdentityID(t.Context(), auth.IdentityID().String(), pgtx.Primary)
		if err != nil || found == nil || found.Record().Version != rec.Version {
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
		stored, err := s.Insert(t.Context(), newAuth(t))
		if err != nil {
			t.Fatalf("Insert: %v", err)
		}
		arns := "arn:aws:iam::123456789012:role/app"
		policy, err := stored.Policy().Update(mi.PolicyChanges{TTL: ptr(int64(30))})
		if err != nil {
			t.Fatalf("policy update: %v", err)
		}
		if err := stored.Update(models.AWSChanges{AllowedPrincipalARNs: &arns}, policy); err != nil {
			t.Fatalf("Update model: %v", err)
		}
		updated, err := s.Update(t.Context(), stored)
		if err != nil {
			t.Fatalf("Update: %v", err)
		}
		rec := updated.Record()
		if rec.AllowedPrincipalARNs != arns || rec.Policy.TTL != 30 || rec.Version == stored.Record().Version {
			t.Fatalf("updated = %+v", rec)
		}
	})

	t.Run("update from a stale read is a conflict and leaves the row", func(t *testing.T) {
		stored, err := s.Insert(t.Context(), newAuth(t))
		if err != nil {
			t.Fatalf("Insert: %v", err)
		}
		stale := models.RestoreAWSAuth(stored.Record())
		if _, err := s.Update(t.Context(), stored); err != nil {
			t.Fatalf("first Update: %v", err)
		}
		ids := "999999999999"
		if err := stale.Update(models.AWSChanges{AllowedAccountIDs: &ids}, stale.Policy()); err != nil {
			t.Fatalf("Update model: %v", err)
		}
		_, err = s.Update(t.Context(), stale)
		assertStatus(t, err, http.StatusConflict)
		found, _ := s.FindByIdentityID(t.Context(), stored.IdentityID().String(), pgtx.Primary)
		if found.Record().AllowedAccountIDs != "123456789012" {
			t.Fatalf("row changed by a refused update: %+v", found.Record())
		}
	})

	t.Run("update of a deleted config is not found", func(t *testing.T) {
		stored, err := s.Insert(t.Context(), newAuth(t))
		if err != nil {
			t.Fatalf("Insert: %v", err)
		}
		deleted, err := s.DeleteByIdentityID(t.Context(), stored.IdentityID().String())
		if err != nil || deleted == nil || deleted.ID() != stored.ID() {
			t.Fatalf("DeleteByIdentityID = %+v, %v", deleted, err)
		}
		_, err = s.Update(t.Context(), stored)
		assertStatus(t, err, http.StatusNotFound)
	})
}

func ptr[T any](v T) *T { return &v }
