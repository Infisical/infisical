package store

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"math/rand/v2"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/iputil"
	"github.com/infisical/api/internal/platform/keystore"
)

// Redis keys, TTLs and value shapes below are shared with pods of the TypeScript
// backend and with internal/platform/auth/apiauth; do not change them.
const (
	revocationVersionTTL  = 604800 * time.Second
	revocationVerdictTTL  = 600 * time.Second
	revocationVerdictJitt = 120 * time.Second
	trustedIPsTTL         = 300 * time.Second
	trustedIPsRedelete    = time.Second
	loginDebounce         = 10 * time.Second
)

// RevocationVerdict is a cached answer to "is this token revoked". V is the
// identity's revocation version the answer was computed at.
type RevocationVerdict struct {
	Deny models.RevocationDenyReason `json:"deny,omitempty"`
	V    *int64                      `json:"v,omitempty"`
}

// RevocationCache holds the per-identity revocation version and per-token verdicts.
type RevocationCache struct{ ks keystore.KeyStore }

func NewRevocationCache(ks keystore.KeyStore) *RevocationCache { return &RevocationCache{ks: ks} }

func revocationFingerprint(t models.RevocationCheckedToken) string {
	// JSON.stringify([tokenId, issuedAtMs, clientSecretId, authMethod]) in the TypeScript backend.
	raw, _ := json.Marshal([]any{t.TokenID, t.IssuedAtMs, t.ClientSecretID, t.AuthMethod})
	sum := sha256.Sum256(raw)
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func parseVersion(raw string, found bool) *int64 {
	if !found {
		return nil
	}
	v, err := strconv.ParseFloat(raw, 64)
	if err != nil {
		return nil
	}
	n := int64(v)
	return &n
}

// FindVersionAndVerdict reads the version from the primary so a bump is seen at once.
func (c *RevocationCache) FindVersionAndVerdict(ctx context.Context, t models.RevocationCheckedToken) (version *int64, verdict *RevocationVerdict, err error) {
	rawVersion, found, err := c.ks.GetItemPrimary(ctx, keystore.PrefixIdentityRevocationVersion(t.IdentityID))
	if err != nil {
		return nil, nil, err
	}
	rawVerdict, verdictFound, err := c.ks.LookupItem(ctx, keystore.PrefixIdentityRevocationVerdict(t.IdentityID, revocationFingerprint(t)))
	if err != nil {
		return nil, nil, err
	}
	version = parseVersion(rawVersion, found)
	if !verdictFound || rawVerdict == "" {
		return version, nil, nil
	}
	var parsed *RevocationVerdict
	if json.Unmarshal([]byte(rawVerdict), &parsed) != nil || parsed == nil {
		return version, nil, nil
	}
	if parsed.Deny != "" && !models.IsKnownDenyReason(parsed.Deny) {
		parsed.Deny = models.DenyAuthMethod
	}
	return version, parsed, nil
}

func (c *RevocationCache) SeedVersion(ctx context.Context, identityID string) (*int64, error) {
	key := keystore.PrefixIdentityRevocationVersion(identityID)
	raw, found, err := c.ks.GetItemPrimary(ctx, key)
	if err != nil {
		return nil, err
	}
	if found {
		return parseVersion(raw, true), nil
	}
	if _, err := c.ks.SetItemWithExpiryNX(ctx, key, revocationVersionTTL, strconv.FormatInt(time.Now().UnixMilli(), 10)); err != nil {
		return nil, err
	}
	raw, found, err = c.ks.GetItemPrimary(ctx, key)
	if err != nil {
		return nil, err
	}
	return parseVersion(raw, found), nil
}

func (c *RevocationCache) PutVerdict(ctx context.Context, t models.RevocationCheckedToken, verdict RevocationVerdict) error {
	raw, err := json.Marshal(verdict)
	if err != nil {
		return err
	}
	ttl := revocationVerdictTTL + time.Duration(rand.Int64N(int64(2*revocationVerdictJitt))) - revocationVerdictJitt //nolint:gosec // jitter, not a secret
	return c.ks.SetItemWithExpiry(ctx, keystore.PrefixIdentityRevocationVerdict(t.IdentityID, revocationFingerprint(t)), ttl, string(raw))
}

func (c *RevocationCache) BumpVersion(ctx context.Context, identityID string) error {
	_, err := c.ks.IncrementSeededWithExpiry(ctx, keystore.PrefixIdentityRevocationVersion(identityID), time.Now().UnixMilli(), revocationVersionTTL)
	return err
}

// TokenUsesCache counts the uses a usage-limited token has left.
type TokenUsesCache struct{ ks keystore.KeyStore }

func NewTokenUsesCache(ks keystore.KeyStore) *TokenUsesCache { return &TokenUsesCache{ks: ks} }

// FindRemaining returns nil when no counter exists.
func (c *TokenUsesCache) FindRemaining(ctx context.Context, identityID, tokenID string) (*int64, error) {
	raw, found, err := c.ks.LookupItem(ctx, keystore.PrefixIdentityTokenUsesRemaining(identityID, tokenID))
	if err != nil || !found {
		return nil, err
	}
	n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil {
		return nil, nil //nolint:nilerr,nilnil // an unreadable counter is a missing one
	}
	return &n, nil
}

func (c *TokenUsesCache) SetRemaining(ctx context.Context, identityID, tokenID string, usesRemaining, ttlSeconds int64) error {
	return c.ks.SetItemWithExpiry(ctx, keystore.PrefixIdentityTokenUsesRemaining(identityID, tokenID),
		time.Duration(ttlSeconds)*time.Second, strconv.FormatInt(usesRemaining, 10))
}

// TrustedIPCache caches an auth method's access token trusted IPs per identity.
type TrustedIPCache struct {
	ks            keystore.KeyStore
	logger        *slog.Logger
	redeleteDelay time.Duration
}

func NewTrustedIPCache(ks keystore.KeyStore, logger *slog.Logger) *TrustedIPCache {
	return &TrustedIPCache{ks: ks, logger: logger, redeleteDelay: trustedIPsRedelete}
}

type trustedIPsPayload struct {
	AccessTokenTrustedIPs []iputil.TrustedIP `json:"accessTokenTrustedIps"`
}

func (c *TrustedIPCache) GetOrLoad(ctx context.Context, identityID, authMethod string, load func(ctx context.Context) ([]iputil.TrustedIP, error)) ([]iputil.TrustedIP, error) {
	key := keystore.PrefixIdentityTrustedIps(identityID, authMethod)
	if raw, found, err := c.ks.GetItemPrimary(ctx, key); err == nil && found {
		var cached trustedIPsPayload
		if json.Unmarshal([]byte(raw), &cached) == nil {
			return cached.AccessTokenTrustedIPs, nil
		}
	}
	ips, err := load(ctx)
	if err != nil {
		return nil, err
	}
	if raw, err := json.Marshal(trustedIPsPayload{AccessTokenTrustedIPs: ips}); err == nil {
		if err := c.ks.SetItemWithExpiry(ctx, key, trustedIPsTTL, string(raw)); err != nil {
			c.logger.WarnContext(ctx, "identity-trusted-ips: failed to write cache", "identityId", identityID, "error", err)
		}
	}
	return ips, nil
}

// Invalidate deletes the entry now and once more after a delay: a request that
// loaded the old row just before the write may put it back in between.
func (c *TrustedIPCache) Invalidate(ctx context.Context, identityID, authMethod string) {
	key := keystore.PrefixIdentityTrustedIps(identityID, authMethod)
	if _, err := c.ks.DeleteItem(ctx, key); err != nil {
		c.logger.WarnContext(ctx, "identity-trusted-ips: failed to invalidate cache", "identityId", identityID, "error", err)
	}
	time.AfterFunc(c.redeleteDelay, func() {
		bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if _, err := c.ks.DeleteItem(bg, key); err != nil {
			c.logger.WarnContext(bg, "identity-trusted-ips: failed delayed re-delete", "identityId", identityID, "error", err)
		}
	})
}

// DebounceCache lets one caller per key through every ten seconds.
type DebounceCache struct {
	ks  keystore.KeyStore
	key func(id string) string
}

// NewLastLoginDebounceCache limits how often an identity's last login is written.
func NewLastLoginDebounceCache(ks keystore.KeyStore) *DebounceCache {
	return &DebounceCache{ks: ks, key: keystore.PrefixIdentityLastLoginDebounce}
}

// NewClientSecretUsageDebounceCache limits how often a client secret's usage is written.
func NewClientSecretUsageDebounceCache(ks keystore.KeyStore) *DebounceCache {
	return &DebounceCache{ks: ks, key: keystore.PrefixIdentityUaClientSecretUsageDebounce}
}

func (c *DebounceCache) Claim(ctx context.Context, id string) (bool, error) {
	return c.ks.SetItemWithExpiryNX(ctx, c.key(id), loginDebounce, "1")
}

// LockSettings are the retry settings of the lock a lockout update runs under.
type LockSettings struct {
	Duration    time.Duration
	RetryCount  int
	RetryDelay  time.Duration
	RetryJitter time.Duration
}

// LockoutCache holds the failed-login state of an identity's auth method credentials.
type LockoutCache struct {
	ks     keystore.KeyStore
	logger *slog.Logger
}

func NewLockoutCache(ks keystore.KeyStore, logger *slog.Logger) *LockoutCache {
	return &LockoutCache{ks: ks, logger: logger}
}

func lockoutItemKey(s models.LockoutSelector) string {
	return keystore.PrefixIdentityLockoutState(s.IdentityID, string(s.AuthMethod), s.Slug)
}

// Find reads the primary: a lockout recorded a moment ago must refuse the next attempt.
func (c *LockoutCache) Find(ctx context.Context, s models.LockoutSelector) (*models.LockoutState, error) {
	raw, found, err := c.ks.GetItemPrimary(ctx, lockoutItemKey(s))
	if err != nil || !found || raw == "" {
		return nil, err
	}
	var state models.LockoutState
	if json.Unmarshal([]byte(raw), &state) != nil {
		return nil, nil //nolint:nilnil // unreadable state is no state
	}
	return &state, nil
}

func (c *LockoutCache) Save(ctx context.Context, s models.LockoutSelector, state models.LockoutState, expirySeconds int64) error {
	raw, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return c.ks.SetIndexedItemWithExpiry(ctx, keystore.IndexedItem{
		IndexKey: keystore.PrefixIdentityLockoutIndex(s.IdentityID), Member: keystore.PrefixIdentityLockoutMember(string(s.AuthMethod), s.Slug),
		ItemKey: lockoutItemKey(s), Value: string(raw), Expiry: time.Duration(expirySeconds) * time.Second, Indexed: state.LockedOut,
	})
}

func (c *LockoutCache) Clear(ctx context.Context, s models.LockoutSelector) error {
	return c.ks.DeleteIndexedItems(ctx, keystore.PrefixIdentityLockoutIndex(s.IdentityID),
		[]string{keystore.PrefixIdentityLockoutMember(string(s.AuthMethod), s.Slug)}, []string{lockoutItemKey(s)})
}

// ClearForAuthMethod removes every lockout of one auth method and returns how many there were.
func (c *LockoutCache) ClearForAuthMethod(ctx context.Context, identityID string, authMethod auth.IdentityAuthMethod) (int, error) {
	index := keystore.PrefixIdentityLockoutIndex(identityID)
	members, err := c.ks.SortedSetMembersPrimary(ctx, index)
	if err != nil {
		return 0, err
	}
	prefix := string(authMethod) + ":"
	var matching, itemKeys []string
	for _, m := range members {
		if slug, ok := strings.CutPrefix(m, prefix); ok {
			matching = append(matching, m)
			itemKeys = append(itemKeys, lockoutItemKey(models.LockoutSelector{IdentityID: identityID, AuthMethod: authMethod, Slug: slug}))
		}
	}
	if len(matching) == 0 {
		return 0, nil
	}
	return len(matching), c.ks.DeleteIndexedItems(ctx, index, matching, itemKeys)
}

// ListLockedAuthMethods returns the auth methods with a lockout still in force.
func (c *LockoutCache) ListLockedAuthMethods(ctx context.Context, identityID string) ([]string, error) {
	members, err := c.ks.SortedSetRangeByScore(ctx, keystore.PrefixIdentityLockoutIndex(identityID), strconv.FormatInt(time.Now().UnixMilli(), 10), "+inf")
	if err != nil {
		return nil, err
	}
	var methods []string
	seen := map[string]bool{}
	for _, m := range members {
		if i := strings.Index(m, ":"); i > 0 && !seen[m[:i]] {
			seen[m[:i]] = true
			methods = append(methods, m[:i])
		}
	}
	return methods, nil
}

// WithLock runs work while holding the selector's lock, so concurrent failed
// logins count one at a time. A lock that cannot be taken is a 429.
func (c *LockoutCache) WithLock(ctx context.Context, s models.LockoutSelector, settings LockSettings, work func(ctx context.Context) error) error {
	lock, err := c.ks.AcquireLock(ctx, []string{keystore.PrefixIdentityLockoutLock(lockoutItemKey(s))}, settings.Duration,
		&keystore.LockSettings{RetryCount: settings.RetryCount, RetryDelay: settings.RetryDelay, RetryJitter: settings.RetryJitter})
	if err != nil {
		c.logger.InfoContext(ctx, "identity login failed to acquire lock", "identityId", s.IdentityID, "authMethod", s.AuthMethod)
		return errutil.RateLimit("Failed to acquire lock: rate limit exceeded")
	}
	defer func() {
		if err := lock.Release(context.WithoutCancel(ctx)); err != nil {
			c.logger.WarnContext(ctx, "identity login failed to release lock", "identityId", s.IdentityID, "error", err)
		}
	}()
	return work(ctx)
}
