package service_test

import (
	"context"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/orgstats/models"
	"github.com/infisical/api/internal/domain/platform/orgstats/service"
	orgstatstest "github.com/infisical/api/internal/domain/platform/orgstats/testing"
	"github.com/infisical/api/internal/platform/auth"
)

type fakeKeyStore struct {
	items map[string]string
	ttls  map[string]time.Duration
	err   error
}

func (k *fakeKeyStore) GetItem(_ context.Context, key string) (string, error) {
	return k.items[key], k.err
}

func (k *fakeKeyStore) SetItemWithExpiry(_ context.Context, key string, expiry time.Duration, value string) error {
	if k.err != nil {
		return k.err
	}
	k.items[key], k.ttls[key] = value, expiry
	return nil
}

func newService() (*service.Service, *orgstatstest.FakeStore, *fakeKeyStore, *auth.Identity) {
	store := orgstatstest.NewFakeStore()
	keys := &fakeKeyStore{items: map[string]string{}, ttls: map[string]time.Duration{}}
	svc := service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{Store: store, KeyStore: keys})
	return svc, store, keys, &auth.Identity{Actor: auth.ActorTypeUser, OrgID: uuid.New()}
}

func TestProductStats_CountsTheActorsOrganization(t *testing.T) {
	svc, store, _, actor := newService()
	orgID := actor.OrgID.String()
	store.AddProject(orgstatstest.FakeProject{OrgID: orgID, Type: models.ProjectTypeSecretManager, Environments: 3})
	store.AddProject(orgstatstest.FakeProject{OrgID: "another-org", Type: models.ProjectTypeSecretManager, Environments: 9})
	store.Findings[orgID] = 7

	stats, err := svc.ProductStats(context.Background(), actor)
	if err != nil {
		t.Fatalf("ProductStats: %v", err)
	}
	if stats.ProjectsByType[models.ProjectTypeSecretManager] != 1 || stats.Environments != 3 || stats.ScanningFindings != 7 {
		t.Fatalf("stats = %+v", stats)
	}
}

func TestProductStats_FindingsAreCachedForFiveMinutes(t *testing.T) {
	svc, store, keys, actor := newService()
	orgID := actor.OrgID.String()
	store.Findings[orgID] = 7

	if _, err := svc.ProductStats(context.Background(), actor); err != nil {
		t.Fatalf("ProductStats: %v", err)
	}
	key := "org-secret-scanning-findings-count:" + orgID
	if keys.items[key] != "7" || keys.ttls[key] != 5*time.Minute {
		t.Fatalf("cache = %q for %v", keys.items[key], keys.ttls[key])
	}

	store.Findings[orgID] = 8
	stats, err := svc.ProductStats(context.Background(), actor)
	if err != nil || stats.ScanningFindings != 7 || store.FindingsReads != 1 {
		t.Fatalf("findings = %d after %d counts, %v", stats.ScanningFindings, store.FindingsReads, err)
	}
}

func TestProductStats_KeyStoreFailureFallsBackToCounting(t *testing.T) {
	svc, store, keys, actor := newService()
	store.Findings[actor.OrgID.String()] = 4
	keys.err = errors.New("redis down")

	stats, err := svc.ProductStats(context.Background(), actor)
	if err != nil || stats.ScanningFindings != 4 {
		t.Fatalf("findings = %v, %v", stats, err)
	}
}

func TestProductStats_StoreFailure(t *testing.T) {
	svc, store, keys, actor := newService()
	store.Err = errors.New("db down")
	if _, err := svc.ProductStats(context.Background(), actor); err == nil {
		t.Fatal("a failed count produced stats")
	}
	if len(keys.items) != 0 {
		t.Fatal("a failed count was cached")
	}
}
