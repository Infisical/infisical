package server

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"os"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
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
			smtp := mail.Config{
				Host: cfg.SMTPHost,
				Port: cfg.SMTPPort,
				// TODO(port): config. SMTP_HELO_HOST and SMTP_OAUTH_* are not in config.Config yet.
				HeloHost:              os.Getenv("SMTP_HELO_HOST"),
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

			oauth := mail.OAuthConfig{
				TokenURL:     os.Getenv("SMTP_OAUTH_TOKEN_URL"),
				ClientID:     os.Getenv("SMTP_OAUTH_CLIENT_ID"),
				ClientSecret: os.Getenv("SMTP_OAUTH_CLIENT_SECRET"),
				Scope:        os.Getenv("SMTP_OAUTH_SCOPE"),
				RefreshToken: os.Getenv("SMTP_OAUTH_REFRESH_TOKEN"),
			}
			if oauth.TokenURL != "" && oauth.ClientID != "" {
				lock, err := newKeyStoreLock(w.Infra.KeyStore)
				if err != nil {
					return err
				}
				refreshTokens := mail.NewRefreshTokenStore(w.Logger, mail.RefreshTokenStoreDeps{
					Records: mail.NewPostgresRefreshTokens(pgtx.PoolConn(w.Infra.DB)),
					Lock:    lock,
					Cipher:  unportedRootKeyCipher{},
				})
				smtp.OAuth = mail.NewOAuthTokens(oauth, refreshTokens)
			}

			mailer, err := mail.NewSMTPMailer(w.Logger, smtp)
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

// TODO(port): kms-core. Encrypting with the instance root key is not exposed by the Go KMS service
// yet, so a rotated SMTP OAuth refresh token cannot be stored: the mailer keeps it in memory and
// logs the failed save, and a token stored by the TS backend cannot be read.
type unportedRootKeyCipher struct{}

var errRootKeyCipherNotPorted = errutil.InternalServer("root key encryption is not ported to the Go backend").
	WithName("NotImplemented").WithStatus(501)

func (unportedRootKeyCipher) Encrypt([]byte) ([]byte, error) { return nil, errRootKeyCipherNotPorted }
func (unportedRootKeyCipher) Decrypt([]byte) ([]byte, error) { return nil, errRootKeyCipherNotPorted }
