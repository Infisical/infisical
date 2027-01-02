package clients

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
)

// LockoutKeys is the part of the key store the lockouts use.
type LockoutKeys interface {
	GetItemPrimary(ctx context.Context, key string) (value string, found bool, err error)
	SetIndexedItemWithExpiry(ctx context.Context, item keystore.IndexedItem) error
	DeleteIndexedItems(ctx context.Context, indexKey string, members []string, itemKeys []string) error
	SortedSetMembersPrimary(ctx context.Context, key string) ([]string, error)
	AcquireLock(ctx context.Context, resources []string, duration time.Duration, settings *keystore.LockSettings) (*keystore.Lock, error)
}

// Lockouts keeps failed-login state in Redis under the keys the TypeScript backend uses, so
// pods of both backends count the same failures. Only a locked username is indexed, which is
// what the identity list reads to show a locked auth method.
type Lockouts struct {
	Keys   LockoutKeys
	Logger *slog.Logger
}

var _ service.Lockouts = (*Lockouts)(nil)

func lockoutItemKey(key service.LockoutKey) string {
	return keystore.PrefixIdentityLockoutState(key.IdentityID.String(), string(key.AuthMethod), key.Slug)
}

func (l *Lockouts) Find(ctx context.Context, key service.LockoutKey) (*mi.LockoutState, error) {
	raw, found, err := l.Keys.GetItemPrimary(ctx, lockoutItemKey(key))
	if err != nil {
		return nil, err
	}
	var state mi.LockoutState
	if !found || raw == "" || json.Unmarshal([]byte(raw), &state) != nil {
		return nil, nil //nolint:nilnil,nilerr // no readable state is no recent failure
	}
	return &state, nil
}

func (l *Lockouts) Save(ctx context.Context, key service.LockoutKey, state mi.LockoutState, expirySeconds int) error {
	value, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return l.Keys.SetIndexedItemWithExpiry(ctx, keystore.IndexedItem{
		IndexKey: keystore.PrefixIdentityLockoutIndex(key.IdentityID.String()),
		Member:   keystore.PrefixIdentityLockoutMember(string(key.AuthMethod), key.Slug),
		ItemKey:  lockoutItemKey(key), Value: string(value),
		Expiry: time.Duration(expirySeconds) * time.Second, Indexed: state.LockedOut,
	})
}

// Clear removes the state and its index entry together, or the index keeps reporting a lockout
// whose key is gone.
func (l *Lockouts) Clear(ctx context.Context, key service.LockoutKey) error {
	return l.Keys.DeleteIndexedItems(ctx, keystore.PrefixIdentityLockoutIndex(key.IdentityID.String()),
		[]string{keystore.PrefixIdentityLockoutMember(string(key.AuthMethod), key.Slug)}, []string{lockoutItemKey(key)})
}

func (l *Lockouts) ClearForAuthMethod(ctx context.Context, identityID uuid.UUID, method auth.IdentityAuthMethod) (int, error) {
	indexKey := keystore.PrefixIdentityLockoutIndex(identityID.String())
	members, err := l.Keys.SortedSetMembersPrimary(ctx, indexKey)
	if err != nil {
		return 0, err
	}
	prefix := keystore.PrefixIdentityLockoutMember(string(method), "")
	var matching, itemKeys []string
	for _, member := range members {
		if slug, ok := strings.CutPrefix(member, prefix); ok {
			matching = append(matching, member)
			itemKeys = append(itemKeys, lockoutItemKey(service.LockoutKey{IdentityID: identityID, AuthMethod: method, Slug: slug}))
		}
	}
	if len(matching) == 0 {
		return 0, nil
	}
	if err := l.Keys.DeleteIndexedItems(ctx, indexKey, matching, itemKeys); err != nil {
		return 0, err
	}
	return len(matching), nil
}

func (l *Lockouts) WithLock(ctx context.Context, key service.LockoutKey, work func(ctx context.Context) error) error {
	lock, err := l.Keys.AcquireLock(ctx, []string{keystore.PrefixIdentityLockoutLock(lockoutItemKey(key))}, 500*time.Millisecond,
		&keystore.LockSettings{RetryCount: 10, RetryDelay: 300 * time.Millisecond, RetryJitter: 100 * time.Millisecond})
	if err != nil {
		l.Logger.InfoContext(ctx, "identity login failed to acquire lock", slog.Any("identityId", key.IdentityID), slog.Any("authMethod", key.AuthMethod))
		return errutil.RateLimit("Failed to acquire lock: rate limit exceeded").WithErr(err)
	}
	defer func() {
		// The request's context may be canceled; the lock must still be released.
		_ = lock.Release(context.WithoutCancel(ctx)) //nolint:errcheck // the lock expires by itself when the release fails
	}()
	return work(ctx)
}
