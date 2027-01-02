package service

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontroltest "github.com/infisical/api/internal/domain/platform/accesscontrol/testing"
	"github.com/infisical/api/internal/platform/keystore"
)

// countingGrants counts full reads, to show what the cache saved.
type countingGrants struct {
	*accesscontroltest.FakeGrants
	loads, fingerprints int
}

func (c *countingGrants) FindActorGrants(ctx context.Context, actor models.Actor, scope models.Scope) (models.ActorGrants, error) {
	c.loads++
	return c.FakeGrants.FindActorGrants(ctx, actor, scope)
}

func (c *countingGrants) FindGrantsFingerprint(ctx context.Context, actor models.Actor, orgID uuid.UUID, projectID string) (string, error) {
	c.fingerprints++
	return c.FakeGrants.FindGrantsFingerprint(ctx, actor, orgID, projectID)
}

type brokenCache struct{}

func (brokenCache) GetItem(context.Context, string) (string, error) { return "", errors.New("down") }
func (brokenCache) SetItemWithExpiry(context.Context, string, time.Duration, string) error {
	return errors.New("down")
}
func (brokenCache) DeleteItem(context.Context, string) (int64, error) { return 0, errors.New("down") }

func newService(cache Cache, interval time.Duration) (*ActorGrants, *countingGrants) {
	grants := &countingGrants{FakeGrants: accesscontroltest.NewFakeGrants()}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	return NewActorGrants(logger, ActorGrantsDeps{Grants: grants, Cache: cache, FingerprintCheckInterval: interval}), grants
}

func TestGetCachedProjectGrants_ServesFromCacheWhileMarkerIsFresh(t *testing.T) {
	svc, grants := newService(keystore.NewMemoryKeyStore(), time.Minute)
	org, project := uuid.New(), "p1"
	actor := models.Actor{Kind: models.ActorUser, ID: uuid.New()}
	ends := time.Now().Add(time.Hour)
	grants.AddMembership(models.ProjectScope(org, project), actor, true, accesscontroltest.RoleSeed{Role: "member", IsTemporary: true, EndsAt: &ends})
	grants.AddAttribute(org, actor, "team", "a")

	for range 3 {
		got, err := svc.GetCachedProjectGrants(t.Context(), actor, org, project)
		if err != nil || !got.HasActiveRole("member", time.Now()) || got.AttributeMap()["team"] != "a" {
			t.Fatalf("got %+v, %v", got.Record(), err)
		}
		if got.HasActiveRole("member", ends) {
			t.Fatal("expected the end time to survive the cache")
		}
	}
	if grants.loads != 1 || grants.fingerprints != 1 {
		t.Errorf("expected one load and one fingerprint, got %d and %d", grants.loads, grants.fingerprints)
	}

	live, _ := grants.FakeGrants.FindGrantsFingerprint(t.Context(), actor, org, project)
	if cached, err := svc.CachedFingerprint(t.Context(), actor, org, project); err != nil || cached != live || grants.fingerprints != 1 {
		t.Errorf("expected the cached fingerprint without a read, got %q, %v", cached, err)
	}
}

func TestGetCachedProjectGrants_ReloadsOnlyWhenTheFingerprintChanges(t *testing.T) {
	svc, grants := newService(keystore.NewMemoryKeyStore(), 0)
	org, project := uuid.New(), "p1"
	actor := models.Actor{Kind: models.ActorUser, ID: uuid.New()}
	grants.AddMembership(models.ProjectScope(org, project), actor, true, accesscontroltest.RoleSeed{Role: "member"})

	for range 2 {
		if _, err := svc.GetCachedProjectGrants(t.Context(), actor, org, project); err != nil {
			t.Fatal(err)
		}
	}
	if grants.loads != 1 || grants.fingerprints != 2 {
		t.Fatalf("expected one load and two fingerprint checks, got %d and %d", grants.loads, grants.fingerprints)
	}

	grants.AddPrivilege(accesscontroltest.PrivilegeSeed{Actor: actor, ProjectID: project, Permissions: []byte(`[["read","secrets"]]`)})
	got, err := svc.GetCachedProjectGrants(t.Context(), actor, org, project)
	if err != nil || len(got.ActivePrivileges(time.Now())) != 1 || grants.loads != 2 {
		t.Errorf("expected the new privilege after a reload, got %d privileges, %d loads, %v", len(got.ActivePrivileges(time.Now())), grants.loads, err)
	}
}

func TestGetCachedProjectGrants_NeverCachesARefusal(t *testing.T) {
	svc, grants := newService(keystore.NewMemoryKeyStore(), time.Minute)
	org, project := uuid.New(), "p1"
	actor := models.Actor{Kind: models.ActorUser, ID: uuid.New()}

	if got, err := svc.GetCachedProjectGrants(t.Context(), actor, org, project); err != nil || got.HasMembership() {
		t.Fatalf("expected a refusal, got %+v, %v", got.Record(), err)
	}
	grants.AddMembership(models.ProjectScope(org, project), actor, true, accesscontroltest.RoleSeed{Role: "member"})
	if got, err := svc.GetCachedProjectGrants(t.Context(), actor, org, project); err != nil || !got.HasMembership() {
		t.Fatalf("expected the new member to get in on the next request, got %v", err)
	}
}

func TestGetCachedProjectGrants_ReadsTheDatabaseWhenTheCacheIsDown(t *testing.T) {
	svc, grants := newService(brokenCache{}, time.Minute)
	org, project := uuid.New(), "p1"
	actor := models.Actor{Kind: models.ActorUser, ID: uuid.New()}
	grants.AddMembership(models.ProjectScope(org, project), actor, true, accesscontroltest.RoleSeed{Role: "member"})

	for range 2 {
		if got, err := svc.GetCachedProjectGrants(t.Context(), actor, org, project); err != nil || !got.HasMembership() {
			t.Fatalf("got %v", err)
		}
	}
	if grants.loads != 2 {
		t.Errorf("expected every read to load, got %d", grants.loads)
	}
}
