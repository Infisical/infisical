package store

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/infisical/api/internal/platform/keystore"
)

const signupOTPLockDuration = 5 * time.Second

type SignupOTPKeyValue interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
	DeleteItem(ctx context.Context, key string) (int64, error)
	AcquireLock(ctx context.Context, resources []string, duration time.Duration, settings *keystore.LockSettings) (*keystore.Lock, error)
}

type signupOTPCache struct{ kv SignupOTPKeyValue }

func NewSignupOTPCache(kv SignupOTPKeyValue) SignupOTPCache { return &signupOTPCache{kv: kv} }

// Key names and the entry's JSON are shared with TS pods during a rolling deploy.
func signupOTPKey(emailHash string) string     { return "email-signup-otp:" + emailHash + ":hash" }
func signupOTPLockKey(emailHash string) string { return "email-signup-otp:" + emailHash + ":lock" }

type signupOTPEntry struct {
	TokenHash string `json:"tokenHash"`
	TriesLeft int    `json:"triesLeft"`
	ExpiresAt int64  `json:"expiresAt"`
}

func (c *signupOTPCache) Put(ctx context.Context, emailHash string, otp SignupOTP, ttl time.Duration) error {
	raw, err := json.Marshal(signupOTPEntry{TokenHash: otp.TokenHash, TriesLeft: otp.TriesLeft, ExpiresAt: otp.ExpiresAt.UnixMilli()})
	if err != nil {
		return fmt.Errorf("encode signup otp: %w", err)
	}
	return c.kv.SetItemWithExpiry(ctx, signupOTPKey(emailHash), ttl, string(raw))
}

func (c *signupOTPCache) Find(ctx context.Context, emailHash string) (*SignupOTP, error) {
	raw, err := c.kv.GetItem(ctx, signupOTPKey(emailHash))
	if err != nil || raw == "" {
		return nil, err
	}
	var entry signupOTPEntry
	if err := json.Unmarshal([]byte(raw), &entry); err != nil {
		return nil, fmt.Errorf("decode signup otp: %w", err)
	}
	return &SignupOTP{TokenHash: entry.TokenHash, TriesLeft: entry.TriesLeft, ExpiresAt: time.UnixMilli(entry.ExpiresAt)}, nil
}

func (c *signupOTPCache) Delete(ctx context.Context, emailHash string) error {
	_, err := c.kv.DeleteItem(ctx, signupOTPKey(emailHash))
	return err
}

func (c *signupOTPCache) WithLock(ctx context.Context, emailHash string, work func(ctx context.Context) error) error {
	lock, err := c.kv.AcquireLock(ctx, []string{signupOTPLockKey(emailHash)}, signupOTPLockDuration, nil)
	if err != nil {
		return fmt.Errorf("lock signup otp: %w", err)
	}
	// Released even when the request was cancelled; otherwise the lock blocks the next guess until it expires.
	defer func() { _ = lock.Release(context.WithoutCancel(ctx)) }()
	return work(ctx)
}
