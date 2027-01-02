// Package service holds the Access Control use cases.
package service

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
)

// GrantStore is the part of store.Grants the service reads.
type GrantStore interface {
	FindActorGrants(ctx context.Context, actor models.Actor, scope models.Scope) (models.ActorGrants, error)
	FindGrantsFingerprint(ctx context.Context, actor models.Actor, orgID uuid.UUID, projectID string) (string, error)
}

// Cache is the key-value store cached grants live in.
type Cache interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
	DeleteItem(ctx context.Context, key string) (int64, error)
}

const (
	// DefaultFingerprintCheckInterval is how long cached grants are served without asking the database
	// whether they changed.
	DefaultFingerprintCheckInterval = 10 * time.Second
	cachedGrantsLifetime            = 10 * time.Minute
)

type ActorGrantsDeps struct {
	Grants GrantStore
	Cache  Cache
	// FingerprintCheckInterval of zero checks the fingerprint on every read, so a change shows on the
	// next request.
	FingerprintCheckInterval time.Duration
}

// ActorGrants answers what an actor holds at a scope. Scope owners build permissions from it.
type ActorGrants struct {
	logger *slog.Logger
	deps   ActorGrantsDeps
}

func NewActorGrants(logger *slog.Logger, deps ActorGrantsDeps) *ActorGrants {
	return &ActorGrants{logger: logger.With(slog.String("service", "access-control/actor-grants")), deps: deps}
}

// Get reads the actor's grants from the database. They are empty without a membership at the scope.
func (s *ActorGrants) Get(ctx context.Context, actor models.Actor, scope models.Scope) (models.ActorGrants, error) {
	return s.deps.Grants.FindActorGrants(ctx, actor, scope)
}

// Fingerprint hashes everything the actor's project grants are read from, including its resources and
// org, for other caches' keys.
func (s *ActorGrants) Fingerprint(ctx context.Context, actor models.Actor, orgID uuid.UUID, projectID string) (string, error) {
	return s.deps.Grants.FindGrantsFingerprint(ctx, actor, orgID, projectID)
}

type cachedGrants struct {
	Fingerprint string                   `json:"fingerprint"`
	Payload     models.ActorGrantsRecord `json:"payload"`
}

// The version in the keys changes with the cached shape, so a deploy never reads an old one. "go" keeps
// these apart from the entries the TS backend writes in its own shape during a mixed rollout.
func grantKeys(projectID string, actor models.Actor) (data, marker string) {
	suffix := fmt.Sprintf("%s:%s:%s", projectID, actor.Kind, actor.ID)
	return "access-control:actor-grants:go1:data:" + suffix, "access-control:actor-grants:go1:marker:" + suffix
}

func (s *ActorGrants) readCached(ctx context.Context, dataKey string) (cachedGrants, bool) {
	raw, err := s.deps.Cache.GetItem(ctx, dataKey)
	if err != nil || raw == "" {
		return cachedGrants{}, false
	}
	var cached cachedGrants
	if err := json.Unmarshal([]byte(raw), &cached); err != nil || cached.Fingerprint == "" {
		return cachedGrants{}, false
	}
	return cached, true
}

func (s *ActorGrants) write(ctx context.Context, key string, lifetime time.Duration, value string) {
	if lifetime <= 0 {
		return
	}
	if err := s.deps.Cache.SetItemWithExpiry(ctx, key, lifetime, value); err != nil {
		s.logger.WarnContext(ctx, "actor grants cache write failed", slog.String("key", key), slog.Any("error", err))
	}
}

// GetCachedProjectGrants serves the actor's project grants from the cache while their fingerprint is
// unchanged. The fingerprint is rechecked once the marker runs out; the cache failing only costs a read.
func (s *ActorGrants) GetCachedProjectGrants(ctx context.Context, actor models.Actor, orgID uuid.UUID, projectID string) (models.ActorGrants, error) {
	dataKey, markerKey := grantKeys(projectID, actor)
	cached, hasData := s.readCached(ctx, dataKey)
	if hasData {
		if marker, err := s.deps.Cache.GetItem(ctx, markerKey); err == nil && marker != "" {
			return s.withoutCachedRefusal(ctx, actor, projectID, models.RestoreActorGrantsRecord(cached.Payload)), nil
		}
	}

	fingerprint, err := s.deps.Grants.FindGrantsFingerprint(ctx, actor, orgID, projectID)
	if err != nil {
		return models.ActorGrants{}, err
	}
	if hasData && cached.Fingerprint == fingerprint {
		s.write(ctx, markerKey, s.deps.FingerprintCheckInterval, "1")
		return s.withoutCachedRefusal(ctx, actor, projectID, models.RestoreActorGrantsRecord(cached.Payload)), nil
	}

	grants, err := s.deps.Grants.FindActorGrants(ctx, actor, models.ProjectScope(orgID, projectID))
	if err != nil {
		return models.ActorGrants{}, err
	}
	// A refusal is never cached: someone just added (a SCIM group push, an accepted invite) must get
	// in on their next request.
	if !grants.HasMembership() {
		return grants, nil
	}
	if encoded, err := json.Marshal(cachedGrants{Fingerprint: fingerprint, Payload: grants.Record()}); err == nil {
		s.write(ctx, dataKey, cachedGrantsLifetime, string(encoded))
		s.write(ctx, markerKey, s.deps.FingerprintCheckInterval, "1")
	}
	return grants, nil
}

func (s *ActorGrants) withoutCachedRefusal(ctx context.Context, actor models.Actor, projectID string, grants models.ActorGrants) models.ActorGrants {
	if grants.HasMembership() {
		return grants
	}
	dataKey, markerKey := grantKeys(projectID, actor)
	for _, key := range []string{dataKey, markerKey} {
		if _, err := s.deps.Cache.DeleteItem(ctx, key); err != nil {
			s.logger.WarnContext(ctx, "actor grants cache refusal delete failed", slog.String("key", key), slog.Any("error", err))
		}
	}
	return grants
}

// CachedFingerprint is the fingerprint of what GetCachedProjectGrants serves right now, so a cache
// keyed by it never pairs a newer fingerprint with older grants.
func (s *ActorGrants) CachedFingerprint(ctx context.Context, actor models.Actor, orgID uuid.UUID, projectID string) (string, error) {
	dataKey, markerKey := grantKeys(projectID, actor)
	if cached, ok := s.readCached(ctx, dataKey); ok {
		if marker, err := s.deps.Cache.GetItem(ctx, markerKey); err == nil && marker != "" {
			return cached.Fingerprint, nil
		}
	}
	return s.deps.Grants.FindGrantsFingerprint(ctx, actor, orgID, projectID)
}
