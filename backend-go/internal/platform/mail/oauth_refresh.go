package mail

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"sync"
	"time"
)

const (
	// The lock has to outlast the whole exchange or a second instance could spend the same refresh
	// token: the read, the token request and the save.
	exchangeLockTTL        = 240 * time.Second
	exchangeLockRetryDelay = 500 * time.Millisecond
	exchangeLockRetries    = 60
	// Instances in the middle of a rolling deploy may still run on the previous SMTP_OAUTH_* values,
	// so a row is only dropped after it sat idle this long.
	replacedTokenRetention = 30 * 24 * time.Hour
	// Queries run while the lock is held, so they cannot be allowed to hang past its lease.
	refreshTokenQueryTimeout = 20 * time.Second
)

// ErrRefreshInProgress is returned when the refresh lock could not be taken.
var ErrRefreshInProgress = errors.New("Could not refresh the SMTP OAuth access token because another Infisical instance is still refreshing it, or Redis is unreachable.") //nolint:staticcheck // message of the TS backend

// RefreshTokenRecords is the smtp_oauth_refresh_tokens table: the newest encrypted refresh token per
// seed fingerprint.
type RefreshTokenRecords interface {
	// Find returns nil when no token is stored for the fingerprint.
	Find(ctx context.Context, seedFingerprint string) ([]byte, error)
	Save(ctx context.Context, seedFingerprint string, encryptedRefreshToken []byte) error
	DeleteOthersUpdatedBefore(ctx context.Context, seedFingerprint string, updatedBefore time.Time) error
}

// ExchangeLock is a lock shared by every instance.
type ExchangeLock interface {
	// TryLock reports whether the lock was free and is now held for ttl.
	TryLock(ctx context.Context, key string, ttl time.Duration) (bool, error)
	Unlock(ctx context.Context, key string) error
}

// RootKeyCipher encrypts with the instance's root encryption key.
type RootKeyCipher interface {
	Encrypt(plaintext []byte) ([]byte, error)
	Decrypt(ciphertext []byte) ([]byte, error)
}

type RefreshTokenStoreDeps struct {
	Records RefreshTokenRecords
	Lock    ExchangeLock
	Cipher  RootKeyCipher
	// Now and Pause default to the real clock.
	Now   func() time.Time
	Pause func(ctx context.Context, d time.Duration)
}

// RefreshTokenStore keeps the newest refresh token in the database so restarts and other instances
// pick it up. Providers that rotate can revoke the old token right away, so only one instance
// exchanges at a time.
type RefreshTokenStore struct {
	logger *slog.Logger
	deps   RefreshTokenStoreDeps

	mu sync.Mutex
	// unsaved is a rotated token that could not be saved. The stored one may already be revoked, so
	// this one keeps being used and the save is retried on the next exchange.
	unsaved *unsavedRefreshToken
	cleanup sync.WaitGroup
}

type unsavedRefreshToken struct {
	seedFingerprint string
	refreshToken    string
}

var _ RefreshTokenExchanger = (*RefreshTokenStore)(nil)

func NewRefreshTokenStore(logger *slog.Logger, deps RefreshTokenStoreDeps) *RefreshTokenStore {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	if deps.Pause == nil {
		deps.Pause = func(ctx context.Context, d time.Duration) {
			select {
			case <-ctx.Done():
			case <-time.After(d):
			}
		}
	}
	return &RefreshTokenStore{logger: logger, deps: deps}
}

// seedFingerprint is the sha256 of JSON.stringify([tokenUrl, clientId, refreshToken]), so rows written
// by the TS backend are found.
func seedFingerprint(seed RefreshTokenSeed) string {
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode([]string{seed.TokenURL, seed.ClientID, seed.RefreshToken})
	sum := sha256.Sum256(bytes.TrimSuffix(encoded.Bytes(), []byte("\n")))
	return hex.EncodeToString(sum[:])
}

func (s *RefreshTokenStore) Exchange(ctx context.Context, seed RefreshTokenSeed, exchange func(ctx context.Context, refreshToken string) (string, error)) error {
	fingerprint := seedFingerprint(seed)
	lockKey := "smtp-oauth-refresh-lock-" + fingerprint
	if err := s.lock(ctx, lockKey); err != nil {
		s.logger.ErrorContext(ctx, "Failed to acquire the SMTP OAuth refresh lock", slog.Any("error", err))
		return ErrRefreshInProgress
	}
	defer func() {
		if err := s.deps.Lock.Unlock(context.WithoutCancel(ctx), lockKey); err != nil {
			s.logger.ErrorContext(ctx, "Failed to release the SMTP OAuth refresh lock", slog.Any("error", err))
		}
	}()

	s.mu.Lock()
	defer s.mu.Unlock()

	current, err := s.currentRefreshToken(ctx, fingerprint, seed)
	if err != nil {
		return err
	}
	next, err := exchange(ctx, current)
	if err != nil {
		return err
	}
	newest := current
	if next != "" {
		newest = next
	}
	if newest != current || s.unsaved != nil {
		s.save(ctx, fingerprint, newest)
	}
	return nil
}

func (s *RefreshTokenStore) lock(ctx context.Context, key string) error {
	var lastErr error
	for attempt := 0; attempt <= exchangeLockRetries; attempt++ {
		if attempt > 0 {
			s.deps.Pause(ctx, exchangeLockRetryDelay)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		locked, err := s.deps.Lock.TryLock(ctx, key, exchangeLockTTL)
		if err == nil && locked {
			return nil
		}
		lastErr = err
	}
	if lastErr == nil {
		lastErr = errors.New("the lock is held by another instance")
	}
	return lastErr
}

func (s *RefreshTokenStore) currentRefreshToken(ctx context.Context, fingerprint string, seed RefreshTokenSeed) (string, error) {
	if s.unsaved != nil && s.unsaved.seedFingerprint == fingerprint {
		return s.unsaved.refreshToken, nil
	}
	ctx, cancel := context.WithTimeout(ctx, refreshTokenQueryTimeout)
	defer cancel()
	encrypted, err := s.deps.Records.Find(ctx, fingerprint)
	if err != nil {
		return "", err
	}
	if encrypted == nil {
		return seed.RefreshToken, nil
	}
	plaintext, err := s.deps.Cipher.Decrypt(encrypted)
	if err != nil {
		return "", err
	}
	return string(plaintext), nil
}

// save never fails the exchange: the access token is already issued, and the rotated refresh token
// is kept in memory when it cannot be stored.
func (s *RefreshTokenStore) save(ctx context.Context, fingerprint, refreshToken string) {
	err := func() error {
		encrypted, err := s.deps.Cipher.Encrypt([]byte(refreshToken))
		if err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), refreshTokenQueryTimeout)
		defer cancel()
		return s.deps.Records.Save(ctx, fingerprint, encrypted)
	}()
	if err != nil {
		s.unsaved = &unsavedRefreshToken{seedFingerprint: fingerprint, refreshToken: refreshToken}
		s.logger.ErrorContext(ctx, "Failed to save the rotated SMTP OAuth refresh token. This instance keeps using it, but other instances and a restart may need a new SMTP_OAUTH_REFRESH_TOKEN.", slog.Any("error", err))
		return
	}
	s.unsaved = nil

	// The cleanup has no reason to hold the lock.
	cleanupCtx := context.WithoutCancel(ctx)
	before := s.deps.Now().Add(-replacedTokenRetention)
	s.cleanup.Add(1)
	go func() {
		defer s.cleanup.Done()
		ctx, cancel := context.WithTimeout(cleanupCtx, refreshTokenQueryTimeout)
		defer cancel()
		if err := s.deps.Records.DeleteOthersUpdatedBefore(ctx, fingerprint, before); err != nil {
			s.logger.ErrorContext(ctx, "Failed to delete replaced SMTP OAuth refresh tokens", slog.Any("error", err))
		}
	}()
}

// Wait blocks until the cleanups started so far have finished. Call it on shutdown.
func (s *RefreshTokenStore) Wait() { s.cleanup.Wait() }
