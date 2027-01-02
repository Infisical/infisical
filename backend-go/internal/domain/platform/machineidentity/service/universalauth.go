package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/auth"
)

const universalAuthLockedMessage = "This identity auth method is temporarily locked, please try again later"

// Two failed logins of one client ID must not both read the counter before either writes it.
var universalAuthLockoutLock = store.LockSettings{
	Duration: 300 * time.Millisecond, RetryCount: 3, RetryDelay: 300 * time.Millisecond, RetryJitter: 100 * time.Millisecond,
}

type UniversalAuthDeps struct {
	UniversalAuths    store.UniversalAuthStore
	ClientSecrets     store.ClientSecretStore
	ClientSecretUsage *store.DebounceCache
	Lockouts          *store.LockoutCache
	Login             *Login
	// Admin, AccessTokens, Limits and SaltRounds serve the configuration routes; login needs none of them.
	Admin        *AuthMethodAdmin
	AccessTokens *AccessTokens
	Limits       ResourceLimits
	SaltRounds   int
	Now          func() time.Time
}

// UniversalAuth logs identities in with a client ID and client secret.
type UniversalAuth struct {
	logger *slog.Logger
	deps   UniversalAuthDeps
}

func NewUniversalAuth(logger *slog.Logger, deps UniversalAuthDeps) *UniversalAuth {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &UniversalAuth{logger: logger, deps: deps}
}

type UniversalAuthLoginInput struct {
	ClientID         string
	ClientSecret     string
	OrganizationSlug string
	IPAddress        string
}

type UniversalAuthLogin struct {
	Issued        *IssuedToken
	Identity      *models.Identity
	UniversalAuth *models.UniversalAuth
	ClientSecret  *models.ClientSecret
}

func (s *UniversalAuth) Login(ctx context.Context, in UniversalAuthLoginInput) (*UniversalAuthLogin, error) {
	universalAuth, err := s.deps.UniversalAuths.FindByClientID(ctx, in.ClientID)
	if err != nil {
		return nil, err
	}
	if universalAuth == nil {
		return nil, models.UnidentifiedLoginRefusal("Invalid credentials", "client_id_not_found")
	}

	var matched *models.ClientSecret
	issued, identity, err := s.deps.Login.Login(ctx, LoginInput{
		IdentityID:          universalAuth.IdentityID(),
		AuthMethod:          auth.IdentityAuthMethodUniversal,
		OrganizationSlug:    in.OrganizationSlug,
		SubOrganizationNoun: "name",
		Policy:              universalAuth.Policy(),
		Verify: func(ctx context.Context, identity *models.Identity, _ *Org) (*VerifiedLogin, error) {
			if err := universalAuth.AssertClientIPTrusted(in.IPAddress); err != nil {
				return nil, err
			}
			matched, err = s.verifyClientSecret(ctx, universalAuth, identity, in.ClientSecret)
			if err != nil {
				return nil, err
			}
			clientSecretID := matched.ID()
			countsEveryUse := matched.HasUsesLimit()
			return &VerifiedLogin{
				ClientSecretID: &clientSecretID,
				OnAuthorized: func(ctx context.Context) error {
					if !countsEveryUse {
						claimed, err := s.deps.ClientSecretUsage.Claim(ctx, clientSecretID)
						if err != nil || !claimed {
							return err
						}
					}
					return s.deps.ClientSecrets.RecordUse(ctx, clientSecretID, s.deps.Now())
				},
			}, nil
		},
	})
	if err != nil {
		return nil, err
	}
	return &UniversalAuthLogin{Issued: issued, Identity: identity, UniversalAuth: universalAuth, ClientSecret: matched}, nil
}

func (s *UniversalAuth) verifyClientSecret(ctx context.Context, universalAuth *models.UniversalAuth, identity *models.Identity, secret string) (*models.ClientSecret, error) {
	policy, selector := universalAuth.LockoutPolicy(), universalAuth.LockoutSelector()
	locked := func() error { return identity.LoginRefusal(universalAuthLockedMessage, "temporarily_locked", "") }

	lockout, err := s.deps.Lockouts.Find(ctx, selector)
	if err != nil {
		return nil, err
	}
	if policy.Refuses(lockout) {
		return nil, locked()
	}

	prefix := models.ClientSecretPrefixOf(secret)
	candidates, err := s.deps.ClientSecrets.ListActive(ctx, universalAuth.ID(), &prefix, false)
	if err != nil {
		return nil, err
	}
	var matched *models.ClientSecret
	for _, candidate := range candidates {
		ok, err := candidate.Matches(secret)
		if err != nil {
			return nil, err
		}
		if ok {
			matched = candidate
			break
		}
	}

	if matched == nil {
		if policy.IsEnabled() {
			err := s.deps.Lockouts.WithLock(ctx, selector, universalAuthLockoutLock, func(ctx context.Context) error {
				latest, err := s.deps.Lockouts.Find(ctx, selector)
				if err != nil {
					return err
				}
				if latest != nil && latest.LockedOut {
					return locked()
				}
				next, expirySeconds := policy.RecordFailure(latest)
				return s.deps.Lockouts.Save(ctx, selector, next, expirySeconds)
			})
			if err != nil {
				return nil, err
			}
		}
		return nil, identity.LoginRefusal("Invalid credentials", "invalid_client_secret", "")
	}

	if lockout != nil {
		if err := s.deps.Lockouts.Clear(ctx, selector); err != nil {
			return nil, err
		}
	}
	if refusal := matched.LoginRefusal(s.deps.Now()); refusal != nil {
		matched.Revoke()
		if _, err := s.deps.ClientSecrets.Update(ctx, matched); err != nil {
			return nil, err
		}
		return nil, identity.LoginRefusal(refusal.Message, refusal.ReasonCode, "")
	}
	return matched, nil
}
