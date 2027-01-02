package server

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"time"

	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Mailer is the name other domains Resolve to send email (mail.Mailer).
const Mailer = "platform/mail"

func init() {
	RegisterDomain(Domain{
		Name: Mailer,
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			env := mail.Env{
				Username: cfg.SMTPUsername,
				Password: cfg.SMTPPassword,
				OAuth: mail.OAuthConfig{
					TokenURL:     cfg.SMTPOAuthTokenURL,
					ClientID:     cfg.SMTPOAuthClientID,
					ClientSecret: cfg.SMTPOAuthClientSecret,
					Scope:        cfg.SMTPOAuthScope,
					RefreshToken: cfg.SMTPOAuthRefreshToken,
				},
			}
			if err := env.Validate(); err != nil {
				return fmt.Errorf("invalid SMTP environment:\n%w", err)
			}

			smtp := mail.Config{
				Host:                  cfg.SMTPHost,
				Port:                  cfg.SMTPPort,
				HeloHost:              cfg.SMTPHeloHost,
				Username:              cfg.SMTPUsername,
				Password:              cfg.SMTPPassword,
				FromName:              cfg.SMTPFromName,
				FromAddress:           cfg.SMTPFromAddress,
				IgnoreTLS:             cfg.SMTPIgnoreTLS,
				RequireTLS:            cfg.SMTPRequireTLS && !cfg.SMTPIgnoreTLS,
				TLSRejectUnauthorized: cfg.SMTPTLSRejectUnauthorized,
				IsCloud:               cfg.IsCloud,
				SiteURL:               cfg.SiteURL,
			}
			if cfg.SMTPCustomCACert != "" {
				pem, err := base64.StdEncoding.DecodeString(cfg.SMTPCustomCACert)
				if err != nil {
					return fmt.Errorf("SMTP_CUSTOM_CA_CERT is not base64: %w", err)
				}
				smtp.CustomCACert = string(pem)
			}

			if env.UsesOAuth() {
				lock, err := newKeyStoreLock(w.Infra.KeyStore)
				if err != nil {
					return err
				}
				refreshTokens := mail.NewRefreshTokenStore(w.Logger, mail.RefreshTokenStoreDeps{
					Records: mail.NewPostgresRefreshTokens(pgtx.PoolConn(w.Infra.DB)),
					Lock:    lock,
					Cipher:  lazyRootKeyCipher{w},
				})
				smtp.OAuth = mail.NewOAuthTokens(&env.OAuth, refreshTokens)
			}

			mailer, err := mail.NewSMTPMailer(w.Logger, &smtp)
			if err != nil {
				return err
			}
			Provide(w, Mailer, mail.Mailer(mailer))
			return nil
		},
	})
}

// keyStoreLock is a lock in Redis: a key set only when absent. Its value names this process, so a
// lock that expired and was taken by another instance is not released by this one.
type keyStoreLock struct {
	keys  keystore.KeyStore
	owner string
}

func newKeyStoreLock(keys keystore.KeyStore) (*keyStoreLock, error) {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return nil, err
	}
	return &keyStoreLock{keys: keys, owner: hex.EncodeToString(id[:])}, nil
}

func (l *keyStoreLock) TryLock(ctx context.Context, key string, ttl time.Duration) (bool, error) {
	return l.keys.SetItemWithExpiryNX(ctx, key, ttl, l.owner)
}

func (l *keyStoreLock) Unlock(ctx context.Context, key string) error {
	holder, err := l.keys.GetItem(ctx, key)
	if err != nil || holder != l.owner {
		return err
	}
	_, err = l.keys.DeleteItem(ctx, key)
	return err
}

// lazyRootKeyCipher resolves the KMS root keys on use: Build order is undefined.
type lazyRootKeyCipher struct{ w *Wiring }

func (c lazyRootKeyCipher) Encrypt(plaintext []byte) ([]byte, error) {
	return Resolve[*kmsservice.RootKeys](c.w, KmsCoreRootKeys).Encrypt(plaintext)
}

func (c lazyRootKeyCipher) Decrypt(ciphertext []byte) ([]byte, error) {
	return Resolve[*kmsservice.RootKeys](c.w, KmsCoreRootKeys).Decrypt(ciphertext)
}
