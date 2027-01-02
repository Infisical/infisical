// Package service signs a user in with their password: the legacy SRP key exchange and the
// password check that ends in a session.
//
// The capability has no store of its own. Accounts belong to useraccount, sessions to usersession;
// sign-in reaches both through the small interfaces below.
package service

import (
	"context"
	"log/slog"
	"slices"
	"time"

	instanceconfigmodels "github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	sessionservice "github.com/infisical/api/internal/domain/platform/usersession/service"
	"github.com/infisical/api/internal/platform/crypto/srp"
	"github.com/infisical/api/internal/platform/errutil"
)

type Users interface {
	FindByUsername(ctx context.Context, username string) (*usermodels.User, error)
	ListPasswordHandshakeKeys(ctx context.Context, username string) ([]usermodels.PasswordHandshakeKeys, error)
	SaveSrpHandshake(ctx context.Context, userID, clientPublicKey, serverPrivateKey string) (salt *string, found bool, err error)
	IncrementFailedPasswordAttempts(ctx context.Context, userID string) error
	ResetFailedPasswordAttempts(ctx context.Context, userID string) error
}

type Sessions interface {
	IssueUserTokens(ctx context.Context, in *sessionservice.IssueUserTokensInput) (*sessionservice.UserTokens, error)
}

type Orgs interface {
	IsAdminOfAnyOrg(ctx context.Context, userID string) (bool, error)
}

type InstanceConfig interface {
	GetLoginPolicy(ctx context.Context) (instanceconfigmodels.LoginPolicy, error)
}

type Deps struct {
	Users          Users
	Sessions       Sessions
	Orgs           Orgs
	InstanceConfig InstanceConfig
	Captcha        *Captcha
	Selection      SelectionDeps
}

type Service struct {
	logger    *slog.Logger
	deps      *Deps
	selection *SelectionDeps
	now       func() time.Time
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	now := deps.Selection.Now
	if now == nil {
		now = time.Now
	}
	return &Service{logger: logger, deps: deps, selection: &deps.Selection, now: now}
}

// One answer for every account that can't take a password, so the refusal doesn't tell which ones exist.
func invalidCredentials() error { return errutil.BadRequest("Invalid credentials") }

type ServerPublicKeyInput struct {
	Email             string
	ClientPublicKey   string
	ProviderAuthToken string
}

type ServerPublicKey struct {
	Salt            *string
	ServerPublicKey string
}

// GenerateServerPublicKey is legacy SRP step one: the server's public key for the client's.
func (s *Service) GenerateServerPublicKey(ctx context.Context, in ServerPublicKeyInput) (*ServerPublicKey, error) {
	keys, err := s.deps.Users.ListPasswordHandshakeKeys(ctx, in.Email)
	if err != nil {
		return nil, err
	}
	// Usernames differing only in case are separate accounts, so an exact match wins when there are several.
	var userEnc *usermodels.PasswordHandshakeKeys
	if len(keys) == 1 {
		userEnc = &keys[0]
	}
	for i := range keys {
		if len(keys) > 1 && keys[i].Username == in.Email {
			userEnc = &keys[i]
			break
		}
	}
	loginPolicy, err := s.deps.InstanceConfig.GetLoginPolicy(ctx)
	if err != nil {
		return nil, err
	}
	if userEnc == nil || !userEnc.IsAccepted || userEnc.Salt == nil || *userEnc.Salt == "" ||
		userEnc.Verifier == nil || *userEnc.Verifier == "" {
		return nil, invalidCredentials()
	}
	// Lockout prevention: an org admin keeps a sign-in method the instance turned off.
	if !loginPolicy.Allows(instanceconfigmodels.LoginMethodEmail) && in.ProviderAuthToken == "" {
		isAdmin, err := s.deps.Orgs.IsAdminOfAnyOrg(ctx, userEnc.UserID)
		if err != nil {
			return nil, err
		}
		if !isAdmin {
			return nil, errutil.BadRequest("Login with email is disabled by administrator.")
		}
	}
	if !slices.Contains(userEnc.AuthMethods, usermodels.AuthMethodEmail) && in.ProviderAuthToken == "" {
		return nil, invalidCredentials()
	}

	serverKey, err := srp.GenerateServerKey(*userEnc.Verifier)
	if err != nil {
		return nil, errutil.InternalServer("Failed to generate SRP server key").WithErrf("generate srp server key: %w", err)
	}
	salt, found, err := s.deps.Users.SaveSrpHandshake(ctx, userEnc.UserID, in.ClientPublicKey, serverKey.PrivateKey)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errutil.InternalServer("Failed  to update encryption key")
	}
	return &ServerPublicKey{Salt: salt, ServerPublicKey: serverKey.PublicKey}, nil
}

type LoginInput struct {
	Email        string
	Password     string
	IP           string
	UserAgent    string
	CaptchaToken string
}

type LoginResult struct {
	Access  string
	Refresh string
	User    *usermodels.User
}

// Login checks the password and, when it matches, signs the user in on the device. The session has
// no organization yet: the user picks one next.
func (s *Service) Login(ctx context.Context, in LoginInput) (*LoginResult, error) {
	email := usermodels.NormalizeEmail(in.Email)
	user, err := s.deps.Users.FindByUsername(ctx, email)
	if err != nil {
		return nil, err
	}
	if user == nil {
		s.logger.ErrorContext(ctx, "Failed to find user for email "+email)
		return nil, invalidCredentials()
	}
	if !user.UsesEmailAuth() || !user.HasPassword() || !user.IsEmailVerified() {
		s.logger.ErrorContext(ctx, "User doesn't have email auth enabled "+email)
		return nil, invalidCredentials()
	}
	loginPolicy, err := s.deps.InstanceConfig.GetLoginPolicy(ctx)
	if err != nil {
		return nil, err
	}
	if !loginPolicy.Allows(instanceconfigmodels.LoginMethodEmail) {
		isAdmin, err := s.deps.Orgs.IsAdminOfAnyOrg(ctx, user.ID())
		if err != nil {
			return nil, err
		}
		if !isAdmin {
			return nil, invalidCredentials()
		}
	}
	if err := s.deps.Captcha.VerifyLogin(ctx, user.FailedPasswordAttempts(), in.CaptchaToken); err != nil {
		return nil, err
	}
	matches, err := user.MatchesPassword(in.Password)
	if err != nil {
		return nil, err
	}
	if !matches {
		if err := s.deps.Users.IncrementFailedPasswordAttempts(ctx, user.ID()); err != nil {
			return nil, err
		}
		return nil, invalidCredentials()
	}
	if err := s.deps.Users.ResetFailedPasswordAttempts(ctx, user.ID()); err != nil {
		return nil, err
	}
	tokens, err := s.deps.Sessions.IssueUserTokens(ctx, &sessionservice.IssueUserTokensInput{
		UserID: user.ID(), IP: in.IP, UserAgent: in.UserAgent, AuthMethod: string(usermodels.AuthMethodEmail),
	})
	if err != nil {
		return nil, err
	}
	return &LoginResult{Access: tokens.Access, Refresh: tokens.Refresh, User: user}, nil
}
