package store

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/keystore"
)

func TestGitHubManifestClaims(t *testing.T) {
	now := time.Now()
	keys := keystore.NewMemoryKeyStoreWithClock(func() time.Time { return now })
	cache := NewGitHubManifestClaimCache(keys)
	ctx := t.Context()
	id, org := uuid.New(), models.Scope{OrgID: uuid.New()}
	claimed, err := cache.ClaimState(ctx, id, 2*time.Second)
	require.NoError(t, err)
	require.True(t, claimed)
	claimed, err = keys.SetItemWithExpiryNX(ctx, "used-github-manifest-state:"+id.String(), time.Minute, "1")
	require.NoError(t, err)
	require.False(t, claimed)
	now = now.Add(2 * time.Second)
	claimed, err = cache.ClaimState(ctx, id, time.Second)
	require.NoError(t, err)
	require.True(t, claimed)
	require.NoError(t, cache.ReleaseState(ctx, id))

	claimed, err = cache.ClaimName(ctx, org, "org-app")
	require.NoError(t, err)
	require.True(t, claimed)
	claimed, err = keys.SetItemWithExpiryNX(ctx, "github-manifest-name-lock:"+org.OrgID.String()+":org:org-app", time.Minute, "1")
	require.NoError(t, err)
	require.False(t, claimed)
	now = now.Add(time.Minute)
	claimed, err = cache.ClaimName(ctx, org, "org-app")
	require.NoError(t, err)
	require.True(t, claimed)
	require.NoError(t, cache.ReleaseName(ctx, org, "org-app"))
	claimed, err = cache.ClaimName(ctx, org, "org-app")
	require.NoError(t, err)
	require.True(t, claimed)
}
