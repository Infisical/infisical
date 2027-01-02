package service

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/mfa/models"
	otmodels "github.com/infisical/api/internal/domain/platform/onetimetoken/models"
	otservice "github.com/infisical/api/internal/domain/platform/onetimetoken/service"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	usersessionservice "github.com/infisical/api/internal/domain/platform/usersession/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// SignInChallengeInput is what an organization selection that requires MFA knows about the sign-in.
type SignInChallengeInput struct {
	User             *usermodels.User
	RootOrgID        string
	AuthMethod       string
	IssuingRootOrgID string
	IdpMfaOrgID      string
	Policy           models.Policy
}

// SignInChallenge is the state carried by the MFA token between organization selection and the
// answer to the challenge.
type SignInChallenge struct {
	User             *usermodels.User
	OrgID            string
	AuthMethod       string
	IssuingRootOrgID string
	IdpMfaOrgID      string
	Allowed          []models.Method
}

type mfaTokenClaims struct {
	jwt.RegisteredClaims
	AuthMethod        string             `json:"authMethod"`
	AuthTokenType     auth.AuthTokenType `json:"authTokenType"`
	UserID            string             `json:"userId"`
	OrganizationID    string             `json:"organizationId,omitempty"`
	IssuingRootOrgID  string             `json:"issuingRootOrgId,omitempty"`
	Email             *string            `json:"email,omitempty"`
	AllowedMfaMethods []models.Method    `json:"allowedMfaMethods"`
	IdpMfaOrgID       string             `json:"idpMfaOrgId,omitempty"`
}

// IssueSignInChallenge signs the MFA token an organization selection answers with, and emails the
// code when email is the method the user is asked for.
func (s *Service) IssueSignInChallenge(ctx context.Context, in SignInChallengeInput) (string, models.Method, error) {
	policyUser := models.PolicyUser{IsMfaEnabled: in.User.IsMfaEnabled(), SelectedMfaMethod: in.User.SelectedMfaMethod()}
	allowed := in.Policy.AllowedMethodsFor(policyUser)
	enrolled, err := s.EnrolledMethods(ctx, in.User)
	if err != nil {
		return "", "", err
	}
	_, method := models.ResolveChallenge(allowed, enrolled, in.User.SelectedMfaMethod())
	if method == "" {
		method = firstOther(allowed, models.MethodEmail)
	}

	lifetime, ok := usersessionservice.ParseLifetime(s.deps.Config.MfaTokenLifetime)
	if !ok {
		return "", "", errutil.InternalServer("Invalid MFA token lifetime")
	}
	now := s.now()
	claims := mfaTokenClaims{
		RegisteredClaims: jwt.RegisteredClaims{IssuedAt: jwt.NewNumericDate(now), ExpiresAt: jwt.NewNumericDate(now.Add(lifetime))},
		AuthMethod:       in.AuthMethod, AuthTokenType: auth.AuthTokenTypeMfaToken, UserID: in.User.ID(),
		OrganizationID: in.RootOrgID, IssuingRootOrgID: in.IssuingRootOrgID, AllowedMfaMethods: allowed, IdpMfaOrgID: in.IdpMfaOrgID,
	}
	if email := in.User.Email(); email != "" {
		claims.Email = &email
	}
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(s.deps.Config.AuthSecret))
	if err != nil {
		return "", "", errutil.InternalServer("Failed to sign the MFA token").WithErr(err)
	}
	if method == models.MethodEmail && in.User.Email() != "" {
		if err := s.sendSignInCode(ctx, in.User.ID(), in.User.Email()); err != nil {
			return "", "", err
		}
	}
	return token, method, nil
}

func firstOther(methods []models.Method, exclude models.Method) models.Method {
	for _, m := range methods {
		if m != exclude {
			return m
		}
	}
	return models.MethodEmail
}

func unauthorizedAccess() error { return errutil.Unauthorized("Unauthorized access") }

// AuthenticateSignInChallenge reads the MFA token a sign-in MFA route is called with.
func (s *Service) AuthenticateSignInChallenge(ctx context.Context, token string) (*SignInChallenge, error) {
	claims := &mfaTokenClaims{}
	_, err := jwt.ParseWithClaims(token, claims, func(t *jwt.Token) (any, error) {
		if t.Method.Alg() != jwt.SigningMethodHS256.Alg() {
			return nil, jwt.ErrTokenSignatureInvalid
		}
		return []byte(s.deps.Config.AuthSecret), nil
	}, jwt.WithTimeFunc(s.now))
	if err != nil {
		return nil, usersessionservice.TokenError(err)
	}
	if claims.AuthTokenType != auth.AuthTokenTypeMfaToken {
		return nil, unauthorizedAccess()
	}
	user, err := s.deps.Stores.Users.FindByID(ctx, claims.UserID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, unauthorizedAccess()
	}
	return &SignInChallenge{
		User: user, OrgID: claims.OrganizationID, AuthMethod: claims.AuthMethod,
		IssuingRootOrgID: claims.IssuingRootOrgID, IdpMfaOrgID: claims.IdpMfaOrgID, Allowed: claims.AllowedMfaMethods,
	}, nil
}

// ResendSignInCode emails a new sign-in code.
func (s *Service) ResendSignInCode(ctx context.Context, challenge *SignInChallenge) error {
	if !containsMethod(challenge.Allowed, models.MethodEmail) {
		return errutil.BadRequest("Email codes are not an allowed MFA method for this organization")
	}
	user, err := s.deps.Stores.Users.FindByID(ctx, challenge.User.ID(), pgtx.Primary)
	if err != nil || user == nil || user.Email() == "" {
		return err
	}
	if err := user.AssertNotLockedForSignIn(s.now()); err != nil {
		return err
	}
	return s.sendSignInCode(ctx, user.ID(), user.Email())
}

func containsMethod(methods []models.Method, method models.Method) bool {
	for _, m := range methods {
		if m == method {
			return true
		}
	}
	return false
}

func (s *Service) sendSignInCode(ctx context.Context, userID, email string) error {
	code, err := s.deps.Tokens.Issue(ctx, otservice.IssueInput{Type: otmodels.TokenTypeEmailMFA, UserID: userID})
	if err != nil {
		return err
	}
	_, err = s.deps.Mailer.SendMail(ctx, mail.Message{
		Template: mail.TemplateEmailMfa, SubjectLine: "Infisical MFA code", Recipients: []string{email},
		Substitutions: map[string]any{
			"code": code, "challengeFor": "sign-in", "preview": "Sign-in attempt requires further verification.",
		},
	})
	return err
}

// SignInMethods is what the MFA page offers: the method it asks for, the ones the user can use, and
// the ones it must enroll when none is usable.
type SignInMethods struct {
	Challenge        models.Method
	Usable           []models.Method
	Enrollable       []models.Method
	HasRecoveryCodes bool
}

func (s *Service) SignInMethods(ctx context.Context, challenge *SignInChallenge) (*SignInMethods, error) {
	enrolled, err := s.EnrolledMethods(ctx, challenge.User)
	if err != nil {
		return nil, err
	}
	codes, err := s.deps.Stores.Factors.FindRecoveryCodes(ctx, challenge.User.ID())
	if err != nil {
		return nil, err
	}
	usable, method := models.ResolveChallenge(challenge.Allowed, enrolled, challenge.User.SelectedMfaMethod())
	enrollable := []models.Method{}
	if len(usable) == 0 {
		for _, m := range challenge.Allowed {
			if m != models.MethodEmail {
				enrollable = append(enrollable, m)
			}
		}
	}
	if method == "" {
		method = models.MethodEmail
		if len(enrollable) > 0 {
			method = enrollable[0]
		}
	}
	if usable == nil {
		usable = []models.Method{}
	}
	return &SignInMethods{Challenge: method, Usable: usable, Enrollable: enrollable, HasRecoveryCodes: codes != nil}, nil
}

// HasPasskeys tells the sign-in page whether to offer a passkey.
func (s *Service) HasPasskeys(ctx context.Context, userID string) (bool, error) {
	count, err := s.deps.Stores.Factors.CountWebAuthnCredentials(ctx, userID)
	return count > 0, err
}

type VerifySignInInput struct {
	Challenge      *SignInChallenge
	Code           string
	Method         models.Method
	IsRecoveryCode bool
	IP             string
	UserAgent      string
}

type SignedIn struct {
	User   *usermodels.User
	Tokens *usersessionservice.UserTokens
}

func accountDeleted() error {
	return errutil.Unauthorized("This account no longer exists. Sign in again.")
}

// VerifySignIn checks the answer to the sign-in challenge and issues the session. A wrong answer
// counts toward the MFA lockout.
func (s *Service) VerifySignIn(ctx context.Context, in VerifySignInInput) (*SignedIn, error) {
	userID := in.Challenge.User.ID()
	user, err := s.deps.Stores.Users.FindByID(ctx, userID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, accountDeleted()
	}
	if err := s.checkSignInAnswer(ctx, user, in); err != nil {
		var appErr *errutil.Error
		if in.IsRecoveryCode && errors.As(err, &appErr) && appErr.Name == "NotFound" {
			return nil, errutil.BadRequest("No recovery codes are configured for this account. Please use another MFA method.")
		}
		if _, lockErr := s.HandleFailedMfaAttempt(ctx, userID); lockErr != nil {
			return nil, lockErr
		}
		return nil, err
	}

	verified, err := s.deps.Stores.Users.FindByID(ctx, userID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if verified == nil {
		return nil, accountDeleted()
	}
	if err := s.ResetMfaLockStatus(ctx, userID); err != nil {
		return nil, err
	}
	tokens, err := s.deps.Issuer.IssueUserTokens(ctx, &usersessionservice.IssueUserTokensInput{
		UserID: userID, IP: in.IP, UserAgent: in.UserAgent, OrganizationID: in.Challenge.OrgID,
		AuthMethod: in.Challenge.AuthMethod, IssuingRootOrgID: in.Challenge.IssuingRootOrgID,
		IsMfaVerified: true, MfaMethod: string(in.Method), IdpMfaOrgID: in.Challenge.IdpMfaOrgID,
	})
	if err != nil {
		return nil, err
	}
	assurance := string(in.Method)
	if in.IsRecoveryCode {
		assurance = models.RecoveryCodeAssurance
	}
	if err := s.RecordRecentMfaAuth(ctx, userID, tokens.TokenVersionID, assurance); err != nil {
		return nil, err
	}
	if in.IsRecoveryCode && verified.Email() != "" {
		s.sendRecoveryCodeUsed(ctx, verified.Email(), in.IP, in.UserAgent)
	}
	return &SignedIn{User: verified, Tokens: tokens}, nil
}

func (s *Service) checkSignInAnswer(ctx context.Context, user *usermodels.User, in VerifySignInInput) error {
	if err := user.AssertNotLockedForSignIn(s.now()); err != nil {
		return err
	}
	switch {
	case in.IsRecoveryCode:
		return s.ConsumeRecoveryCode(ctx, user.ID(), in.Code)
	case !containsMethod(in.Challenge.Allowed, in.Method):
		names := make([]string, len(in.Challenge.Allowed))
		for i, m := range in.Challenge.Allowed {
			names[i] = string(m)
		}
		return errutil.BadRequest("Invalid MFA method. Use one of: %s.", strings.Join(names, ", "))
	}
	switch in.Method {
	case models.MethodEmail:
		_, err := s.deps.Tokens.Consume(ctx, otmodels.Key{Type: otmodels.TokenTypeEmailMFA, UserID: user.ID()}, in.Code)
		return err
	case models.MethodTOTP:
		if len(in.Code) != 6 {
			return errutil.BadRequest("Please use a valid TOTP code.")
		}
		return s.VerifyTotp(ctx, user.ID(), in.Code)
	case models.MethodWebAuthn:
		if in.Code == "" {
			return errutil.BadRequest("WebAuthn session token is required")
		}
		_, err := s.deps.Tokens.Consume(ctx, otmodels.Key{Type: otmodels.TokenTypeWebAuthnSession, UserID: user.ID()}, in.Code)
		return err
	}
	return nil
}

func (s *Service) sendRecoveryCodeUsed(ctx context.Context, email, ip, userAgent string) {
	_, err := s.deps.Mailer.SendMail(ctx, mail.Message{
		Template: mail.TemplateMfaRecoveryCodeUsed, SubjectLine: "A recovery code was used to sign in to your Infisical account",
		Recipients: []string{email},
		Substitutions: map[string]any{
			"email": email, "timestamp": s.now().Format(time.RFC1123Z), "ip": ip, "userAgent": userAgent,
		},
	})
	if err != nil {
		s.logger.ErrorContext(ctx, "Failed to send MFA recovery code used email", "error", err)
	}
}
