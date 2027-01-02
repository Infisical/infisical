package store

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
)

type ManifestKeyStore interface {
	SetItemWithExpiryNX(ctx context.Context, key string, expiry time.Duration, value string) (bool, error)
	DeleteItem(ctx context.Context, key string) (int64, error)
}

type GitHubManifestClaimCache struct{ keys ManifestKeyStore }

func NewGitHubManifestClaimCache(keys ManifestKeyStore) *GitHubManifestClaimCache {
	return &GitHubManifestClaimCache{keys: keys}
}

func manifestStateKey(id uuid.UUID) string { return "used-github-manifest-state:" + id.String() }

func manifestNameKey(scope models.Scope, name string) string {
	project := scope.ProjectID
	if project == "" {
		project = "org"
	}
	return "github-manifest-name-lock:" + scope.OrgID.String() + ":" + project + ":" + name
}

func (c *GitHubManifestClaimCache) ClaimState(ctx context.Context, id uuid.UUID, ttl time.Duration) (bool, error) {
	return c.keys.SetItemWithExpiryNX(ctx, manifestStateKey(id), ttl, "1")
}

func (c *GitHubManifestClaimCache) ReleaseState(ctx context.Context, id uuid.UUID) error {
	_, err := c.keys.DeleteItem(ctx, manifestStateKey(id))
	return err
}

func (c *GitHubManifestClaimCache) ClaimName(ctx context.Context, scope models.Scope, name string) (bool, error) {
	return c.keys.SetItemWithExpiryNX(ctx, manifestNameKey(scope, name), time.Minute, "1")
}

func (c *GitHubManifestClaimCache) ReleaseName(ctx context.Context, scope models.Scope, name string) error {
	_, err := c.keys.DeleteItem(ctx, manifestNameKey(scope, name))
	return err
}
