// Package service holds a user's second factors, the MFA lockout, and the step-up sessions that
// gate sensitive account actions.
package service

import (
	"context"
	usersessionservice "github.com/infisical/api/internal/domain/platform/usersession/service"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/mfa/models"
	"github.com/infisical/api/internal/domain/platform/mfa/store"
	otmodels "github.com/infisical/api/internal/domain/platform/onetimetoken/models"
	otservice "github.com/infisical/api/internal/domain/platform/onetimetoken/service"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Users is the part of the user store MFA writes: its own columns of the user row.
type Users interface {
	FindByID(ctx context.Context, userID string, source pgtx.ReadFrom) (*usermodels.User, error)
	IncrementFailedMfaAttempts(ctx context.Context, userID string) (*usermodels.User, error)
	SaveMfaLock(ctx context.Context, user *usermodels.User) (*usermodels.User, error)
	ResetMfaFailures(ctx context.Context, userID string) error
	Unlock(ctx context.Context, userID string) error
	SaveMfaSettings(ctx context.Context, user *usermodels.User) (*usermodels.User, error)
}

type Stores struct {
	Users   Users
	Factors store.Store
}

// Tokens issues and spends the emailed codes.
type Tokens interface {
	Issue(ctx context.Context, in otservice.IssueInput) (string, error)
	Consume(ctx context.Context, key otmodels.Key, code string) (*otmodels.OneTimeToken, error)
}

// Orgs reads the MFA settings of the user's root organizations.
type Orgs interface {
	FindRootMfaPolicy(ctx context.Context, orgID string) (*models.Policy, error)
	ListMfaEnforcingPolicies(ctx context.Context, userID string) ([]models.Policy, error)
}

// Sessions looks up the user agent of a login session, for a CLI completing a step-up.
type Sessions interface {
	FindSessionUserAgent(ctx context.Context, tokenVersionID, userID string) (string, error)
}

type Config struct {
	SiteURL          string
	IsSmtpConfigured bool
	IsCloud          bool
	AuthSecret       string
	MfaTokenLifetime string
}

// SessionIssuer signs a user in once the sign-in MFA challenge is answered.
type SessionIssuer interface {
	IssueUserTokens(ctx context.Context, in *usersessionservice.IssueUserTokensInput) (*usersessionservice.UserTokens, error)
}

type Deps struct {
	Stores   Stores
	Tx       pgtx.Runner[Stores]
	Keys     keystore.KeyStore
	Tokens   Tokens
	Mailer   mail.Mailer
	Cipher   models.Cipher
	Orgs     Orgs
	Sessions Sessions
	Issuer   SessionIssuer
	Config   Config
	Now      func() time.Time
}

type Service struct {
	deps   Deps
	logger *slog.Logger
	now    func() time.Time
}

func New(logger *slog.Logger, deps *Deps) *Service {
	now := deps.Now
	if now == nil {
		now = time.Now
	}
	return &Service{deps: *deps, logger: logger, now: now}
}
