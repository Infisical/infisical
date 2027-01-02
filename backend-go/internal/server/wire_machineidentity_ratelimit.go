package server

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg"
)

// newIdentityLoginLimiter builds the per-organization limit the login routes of the auth methods
// that name their identity in the request body apply (identity-login-rate-limit.ts).
func newIdentityLoginLimiter(w *Wiring) *ratelimit.IdentityLoginLimiter {
	return ratelimit.NewIdentityLoginLimiter(ratelimit.IdentityLoginDeps{
		Limiter:               newRateLimiter(w.Logger, w.Infra),
		Logger:                w.Logger,
		Cache:                 identityLoginRootOrgCache{ks: w.Infra.KeyStore},
		FindIdentityRootOrgID: identityLoginRootOrgs{db: w.Infra.DB}.find,
	})
}

type identityLoginRootOrgCache struct{ ks keystore.KeyStore }

func (c identityLoginRootOrgCache) Get(ctx context.Context, key string) (string, bool, error) {
	return c.ks.LookupItem(ctx, key)
}

func (c identityLoginRootOrgCache) Set(ctx context.Context, key string, ttl time.Duration, value string) error {
	return c.ks.SetItemWithExpiry(ctx, key, ttl, value)
}

// TODO(port): organizations — replace with its root organization lookup.
type identityLoginRootOrgs struct{ db pg.DB }

func (o identityLoginRootOrgs) find(ctx context.Context, identityID string) (string, error) {
	var rootOrgID string
	err := o.db.Replica().QueryRow(ctx, `
		SELECT COALESCE(o."rootOrgId", o.id)::text FROM identities i JOIN organizations o ON o.id = i."orgId"
		WHERE i.id = @identityId::uuid`, pgx.NamedArgs{"identityId": identityID}).Scan(&rootOrgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Find identity root organization").WithErr(err)
	}
	return rootOrgID, nil
}
