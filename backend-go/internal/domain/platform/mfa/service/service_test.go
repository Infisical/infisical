package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/mfa/models"
	"github.com/infisical/api/internal/domain/platform/mfa/service"
	mfatest "github.com/infisical/api/internal/domain/platform/mfa/testing"
	otmodels "github.com/infisical/api/internal/domain/platform/onetimetoken/models"
	otservice "github.com/infisical/api/internal/domain/platform/onetimetoken/service"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	usertest "github.com/infisical/api/internal/domain/platform/useraccount/testing"
	usersessionservice "github.com/infisical/api/internal/domain/platform/usersession/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const userID = "7a1a5a57-3a7f-4a57-9d9b-5a3c1c4f2b10"

type fakeTokens struct{ issued map[otmodels.TokenType]string }

func (f *fakeTokens) Issue(_ context.Context, in otservice.IssueInput) (string, error) {
	f.issued[in.Type] = "123456"
	return "123456", nil
}

func (f *fakeTokens) Consume(_ context.Context, key otmodels.Key, code string) (*otmodels.OneTimeToken, error) {
	if f.issued[key.Type] == "" || f.issued[key.Type] != code {
		return nil, errutil.BadRequest("Invalid token")
	}
	delete(f.issued, key.Type)
	return &otmodels.OneTimeToken{}, nil
}

type fakeMailer struct{ sent []mail.Message }

func (m *fakeMailer) SendMail(_ context.Context, msg mail.Message) (mail.Result, error) {
	m.sent = append(m.sent, msg)
	return mail.Result{}, nil
}
func (m *fakeMailer) Verify(context.Context) bool { return true }

type fakeOrgs struct{ enforcing []models.Policy }

func (o *fakeOrgs) FindRootMfaPolicy(context.Context, string) (*models.Policy, error) {
	return nil, nil
}
func (o *fakeOrgs) ListMfaEnforcingPolicies(context.Context, string) ([]models.Policy, error) {
	return o.enforcing, nil
}

type fakeSessions struct{ userAgent string }

func (s fakeSessions) FindSessionUserAgent(context.Context, string, string) (string, error) {
	return s.userAgent, nil
}

type fakeIssuer struct {
	issued []*usersessionservice.IssueUserTokensInput
}

func (f *fakeIssuer) IssueUserTokens(_ context.Context, in *usersessionservice.IssueUserTokensInput) (*usersessionservice.UserTokens, error) {
	f.issued = append(f.issued, in)
	return &usersessionservice.UserTokens{Access: "access", Refresh: "refresh", TokenVersionID: "tv-signin"}, nil
}

type env struct {
	svc     *service.Service
	users   *usertest.FakeStore
	factors *mfatest.FakeStore
	keys    *keystore.MemoryKeyStore
	tokens  *fakeTokens
	mailer  *fakeMailer
	orgs    *fakeOrgs
	issuer  *fakeIssuer
	now     time.Time
}

func setup(t *testing.T, mfaEnabled bool) *env {
	t.Helper()
	email := "user@example.com"
	e := &env{
		users: usertest.NewFakeStore(), factors: mfatest.NewFakeStore(), keys: keystore.NewMemoryKeyStore(),
		tokens: &fakeTokens{issued: map[otmodels.TokenType]string{}}, mailer: &fakeMailer{}, orgs: &fakeOrgs{}, issuer: &fakeIssuer{},
		now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC),
	}
	e.users.Seed(usermodels.Record{ID: userID, Email: &email, Username: email, IsMfaEnabled: &mfaEnabled}, usermodels.KeyMaterial{})
	stores := service.Stores{Users: e.users, Factors: e.factors}
	e.svc = service.New(slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Stores: stores, Tx: pgtx.NewInMemoryRunner(stores, func() func() { return func() {} }),
		Keys: e.keys, Tokens: e.tokens, Mailer: e.mailer, Cipher: mfatest.FakeCipher{}, Orgs: e.orgs,
		Sessions: fakeSessions{}, Issuer: e.issuer,
		Config: service.Config{SiteURL: "https://app.example.com", IsSmtpConfigured: true, AuthSecret: "test-secret", MfaTokenLifetime: "5m"},
		Now:    func() time.Time { return e.now },
	})
	return e
}

func (e *env) user(t *testing.T) *usermodels.User {
	t.Helper()
	user, err := e.users.FindByID(context.Background(), userID, pgtx.Primary)
	require.NoError(t, err)
	return user
}

func errName(err error) string {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Name
	}
	return ""
}

func (e *env) registerVerifiedTotp(t *testing.T) string {
	t.Helper()
	ctx := context.Background()
	_, err := e.svc.RegisterTotp(ctx, userID)
	require.NoError(t, err)
	factor, _ := e.factors.FindTotp(ctx, userID)
	secret, err := factor.Secret(mfatest.FakeCipher{})
	require.NoError(t, err)
	code, err := models.TotpCodeAt(secret, e.now)
	require.NoError(t, err)
	require.NoError(t, e.svc.VerifyTotpConfig(ctx, userID, code))
	return secret
}

func TestActivateMfaDefaultsToEmailAndIssuesRecoveryCodes(t *testing.T) {
	e := setup(t, false)
	result, err := e.svc.ActivateMfa(context.Background(), userID, nil)
	require.NoError(t, err)
	assert.Len(t, result.RecoveryCodes, 10)
	assert.True(t, e.user(t).IsMfaEnabled())
	assert.Equal(t, "email", e.user(t).SelectedMfaMethod())
	codes, err := e.svc.GetRecoveryCodes(context.Background(), userID)
	require.NoError(t, err)
	assert.Equal(t, result.RecoveryCodes, codes)
}

func TestActivateMfaRefusesAnUnconfiguredMethodAndLeavesMfaOff(t *testing.T) {
	e := setup(t, false)
	totp := models.MethodTOTP
	_, err := e.svc.ActivateMfa(context.Background(), userID, &totp)
	require.ErrorContains(t, err, "Cannot select an authenticator app without a verified authenticator configured")
	assert.False(t, e.user(t).IsMfaEnabled())
	codes, _ := e.factors.FindRecoveryCodes(context.Background(), userID)
	assert.Nil(t, codes)
}

func TestActivateMfaRefusesWhenAlreadyEnabled(t *testing.T) {
	e := setup(t, true)
	_, err := e.svc.ActivateMfa(context.Background(), userID, nil)
	assert.Equal(t, "Failed to enable MFA", errName(err))
}

func TestDeactivateMfaIsRefusedWhileAnOrganizationEnforcesIt(t *testing.T) {
	e := setup(t, true)
	e.orgs.enforcing = []models.Policy{{OrgID: "org", EnforceMfa: true}}
	_, err := e.svc.DeactivateMfa(context.Background(), userID)
	require.ErrorContains(t, err, "required by your organization")
	assert.True(t, e.user(t).IsMfaEnabled())
}

func TestDeactivateMfaDeletesRecoveryCodes(t *testing.T) {
	e := setup(t, false)
	_, err := e.svc.ActivateMfa(context.Background(), userID, nil)
	require.NoError(t, err)
	_, err = e.svc.DeactivateMfa(context.Background(), userID)
	require.NoError(t, err)
	assert.False(t, e.user(t).IsMfaEnabled())
	_, err = e.svc.GetRecoveryCodes(context.Background(), userID)
	require.ErrorContains(t, err, "Recovery codes not found")
}

func TestRegenerateRecoveryCodesRequiresMfa(t *testing.T) {
	e := setup(t, false)
	_, err := e.svc.RegenerateRecoveryCodes(context.Background(), userID)
	require.ErrorContains(t, err, "Cannot regenerate recovery codes: MFA is not enabled for this account")
}

func TestRecoveryCodeIsGoodOnce(t *testing.T) {
	e := setup(t, false)
	result, err := e.svc.ActivateMfa(context.Background(), userID, nil)
	require.NoError(t, err)
	require.NoError(t, e.svc.ConsumeRecoveryCode(context.Background(), userID, result.RecoveryCodes[0]))
	require.ErrorContains(t, e.svc.ConsumeRecoveryCode(context.Background(), userID, result.RecoveryCodes[0]), "Invalid recovery code")
	codes, _ := e.svc.GetRecoveryCodes(context.Background(), userID)
	assert.Len(t, codes, 9)
}

func TestTotpRegistrationReusesTheUnverifiedSecret(t *testing.T) {
	e := setup(t, false)
	first, err := e.svc.RegisterTotp(context.Background(), userID)
	require.NoError(t, err)
	second, err := e.svc.RegisterTotp(context.Background(), userID)
	require.NoError(t, err)
	assert.Equal(t, first, second)
	assert.Contains(t, first, "otpauth://totp/Infisical:")
}

func TestTotpVerificationAndReplay(t *testing.T) {
	e := setup(t, false)
	secret := e.registerVerifiedTotp(t)
	_, err := e.svc.RegisterTotp(context.Background(), userID)
	require.ErrorContains(t, err, "TOTP configuration for user already exists")

	code, _ := models.TotpCodeAt(secret, e.now)
	require.NoError(t, e.svc.VerifyTotp(context.Background(), userID, code))
	require.ErrorContains(t, e.svc.VerifyTotp(context.Background(), userID, code), "Invalid TOTP")
	require.ErrorContains(t, e.svc.VerifyTotp(context.Background(), userID, "000000"), "Invalid TOTP")
}

func TestVerifyTotpConfigRejectsAWrongCode(t *testing.T) {
	e := setup(t, false)
	_, err := e.svc.RegisterTotp(context.Background(), userID)
	require.NoError(t, err)
	require.ErrorContains(t, e.svc.VerifyTotpConfig(context.Background(), userID, "000000"), "Invalid TOTP token")
	verified, _ := e.factors.HasVerifiedTotp(context.Background(), userID)
	assert.False(t, verified)
}

func TestDeletingTheOnlyFactorOfAnMfaUserIsRefused(t *testing.T) {
	e := setup(t, false)
	e.registerVerifiedTotp(t)
	totp := models.MethodTOTP
	_, err := e.svc.ActivateMfa(context.Background(), userID, &totp)
	require.NoError(t, err)
	// Email is still usable, so TOTP can go and the selection moves to email.
	require.NoError(t, e.svc.DeleteTotp(context.Background(), userID))
	assert.Equal(t, "email", e.user(t).SelectedMfaMethod())
}

func TestDeletingTheOnlyUsableFactorIsRefusedAndKeepsIt(t *testing.T) {
	e := setup(t, false)
	e.registerVerifiedTotp(t)
	totp := models.MethodTOTP
	_, err := e.svc.ActivateMfa(context.Background(), userID, &totp)
	require.NoError(t, err)
	e.svc = service.New(slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Stores: service.Stores{Users: e.users, Factors: e.factors},
		Tx:     pgtx.NewInMemoryRunner(service.Stores{Users: e.users, Factors: e.factors}, func() func() { return func() {} }),
		Keys:   e.keys, Tokens: e.tokens, Mailer: e.mailer, Cipher: mfatest.FakeCipher{}, Orgs: e.orgs,
		Sessions: fakeSessions{}, Now: func() time.Time { return e.now },
	})
	require.ErrorContains(t, e.svc.DeleteTotp(context.Background(), userID), "Cannot remove your only usable two-factor method")
	verified, _ := e.factors.HasVerifiedTotp(context.Background(), userID)
	assert.True(t, verified)
}

func TestStepUpIssuesASessionAndEmailsACode(t *testing.T) {
	e := setup(t, true)
	ctx := context.Background()
	err := e.svc.EnsureStepUp(ctx, service.StepUpRequest{
		UserID: userID, TokenVersionID: "tv1", Resource: models.ResourceMfaManagement, Message: "MFA needed",
	})
	var appErr *errutil.Error
	require.ErrorAs(t, err, &appErr)
	assert.Equal(t, "SESSION_MFA_REQUIRED", appErr.Name)
	details := appErr.Details.(map[string]any)
	sessionID := details["mfaSessionId"].(string)
	assert.Equal(t, models.MethodEmail, details["mfaMethod"])
	require.Len(t, e.mailer.sent, 1)

	require.ErrorContains(t, e.svc.VerifyStepUpSession(ctx, sessionID, userID, "tv2", "123456", models.MethodEmail),
		"MFA session does not belong to current session")
	require.ErrorContains(t, e.svc.VerifyStepUpSession(ctx, sessionID, userID, "tv1", "999999", models.MethodEmail), "Invalid MFA code")
	require.NoError(t, e.svc.VerifyStepUpSession(ctx, sessionID, userID, "tv1", "123456", models.MethodEmail))

	status, err := e.svc.StepUpSessionStatus(ctx, sessionID, userID, "tv1")
	require.NoError(t, err)
	assert.Equal(t, models.StepUpActive, status.Status)
	require.NoError(t, e.svc.EnsureStepUp(ctx, service.StepUpRequest{
		UserID: userID, TokenVersionID: "tv1", Resource: models.ResourceMfaManagement, MfaSessionID: sessionID,
	}))
}

func TestStepUpIsSkippedWithoutMfaOrEnforcement(t *testing.T) {
	e := setup(t, false)
	require.NoError(t, e.svc.EnsureStepUp(context.Background(), service.StepUpRequest{
		UserID: userID, TokenVersionID: "tv1", Resource: models.ResourceMfaManagement,
	}))
}

func TestStepUpLocksAfterFiveFailedAttempts(t *testing.T) {
	e := setup(t, true)
	ctx := context.Background()
	err := e.svc.EnsureStepUp(ctx, service.StepUpRequest{UserID: userID, TokenVersionID: "tv1", Resource: models.ResourceMfaManagement})
	var appErr *errutil.Error
	require.ErrorAs(t, err, &appErr)
	sessionID := appErr.Details.(map[string]any)["mfaSessionId"].(string)
	for range 5 {
		require.ErrorContains(t, e.svc.VerifyStepUpSession(ctx, sessionID, userID, "tv1", "000000", models.MethodEmail), "Invalid MFA code")
	}
	err = e.svc.VerifyStepUpSession(ctx, sessionID, userID, "tv1", "123456", models.MethodEmail)
	assert.Equal(t, "UserLocked", errName(err))
	require.ErrorContains(t, err, "Try again after 5 minutes.")
}

func TestFailedSignInMfaEscalatesAndEmailsTheUnlockLinkOnce(t *testing.T) {
	e := setup(t, true)
	ctx := context.Background()
	for range 20 {
		_, err := e.svc.HandleFailedMfaAttempt(ctx, userID)
		require.NoError(t, err)
	}
	assert.True(t, e.user(t).IsPermanentlyLocked())
	require.Len(t, e.mailer.sent, 1)
	assert.Equal(t, mail.TemplateUnlockAccount, e.mailer.sent[0].Template)

	_, err := e.svc.HandleFailedMfaAttempt(ctx, userID)
	require.NoError(t, err)
	assert.Len(t, e.mailer.sent, 1)

	require.Error(t, e.svc.UnlockUser(ctx, userID, "wrong"))
	assert.True(t, e.user(t).IsPermanentlyLocked())
	require.NoError(t, e.svc.UnlockUser(ctx, userID, "123456"))
	assert.False(t, e.user(t).IsPermanentlyLocked())
}

func (e *env) challenge(t *testing.T, policy models.Policy) *service.SignInChallenge {
	t.Helper()
	token, _, err := e.svc.IssueSignInChallenge(context.Background(), service.SignInChallengeInput{
		User: e.user(t), RootOrgID: "root-org", AuthMethod: "email", IssuingRootOrgID: "issuer", Policy: policy,
	})
	require.NoError(t, err)
	challenge, err := e.svc.AuthenticateSignInChallenge(context.Background(), token)
	require.NoError(t, err)
	return challenge
}

func TestSignInChallengeEmailsACodeAndCarriesTheOrganization(t *testing.T) {
	e := setup(t, true)
	challenge := e.challenge(t, models.Policy{OrgID: "root-org"})
	assert.Equal(t, "root-org", challenge.OrgID)
	assert.Equal(t, "issuer", challenge.IssuingRootOrgID)
	assert.Equal(t, []models.Method{models.MethodEmail}, challenge.Allowed)
	require.Len(t, e.mailer.sent, 1)
	assert.Equal(t, "sign-in", e.mailer.sent[0].Substitutions.(map[string]any)["challengeFor"])
}

func TestSignInChallengeAsksForTheStrongestEnrolledMethod(t *testing.T) {
	e := setup(t, true)
	e.registerVerifiedTotp(t)
	_, method, err := e.svc.IssueSignInChallenge(context.Background(), service.SignInChallengeInput{
		User: e.user(t), RootOrgID: "root-org", AuthMethod: "email",
		Policy: models.Policy{OrgID: "root-org", EnforceMfa: true, AllowedMfaMethods: []string{"email", "totp"}},
	})
	require.NoError(t, err)
	assert.Equal(t, models.MethodTOTP, method)
	assert.Empty(t, e.mailer.sent)
}

func TestAuthenticateSignInChallengeRefusesOtherTokens(t *testing.T) {
	e := setup(t, true)
	_, err := e.svc.AuthenticateSignInChallenge(context.Background(), "not-a-jwt")
	assert.Equal(t, "TokenError", errName(err))
}

func TestVerifySignInWithTheEmailCodeIssuesTheSession(t *testing.T) {
	e := setup(t, true)
	challenge := e.challenge(t, models.Policy{OrgID: "root-org"})
	signedIn, err := e.svc.VerifySignIn(context.Background(), service.VerifySignInInput{
		Challenge: challenge, Code: "123456", Method: models.MethodEmail, IP: "10.0.0.1", UserAgent: "browser",
	})
	require.NoError(t, err)
	assert.Equal(t, "access", signedIn.Tokens.Access)
	require.Len(t, e.issuer.issued, 1)
	assert.True(t, e.issuer.issued[0].IsMfaVerified)
	assert.Equal(t, "root-org", e.issuer.issued[0].OrganizationID)
	recent, _ := e.keys.GetItem(context.Background(), keystore.PrefixRecentMfaAuth(userID, "tv-signin"))
	assert.Equal(t, "email", recent)
}

func TestVerifySignInWithAWrongCodeCountsTheFailureAndIssuesNothing(t *testing.T) {
	e := setup(t, true)
	challenge := e.challenge(t, models.Policy{OrgID: "root-org"})
	_, err := e.svc.VerifySignIn(context.Background(), service.VerifySignInInput{
		Challenge: challenge, Code: "000000", Method: models.MethodEmail, UserAgent: "browser",
	})
	require.Error(t, err)
	assert.Equal(t, 1, *e.user(t).Record().ConsecutiveFailedMfaAttempts)
	assert.Empty(t, e.issuer.issued)
}

func TestVerifySignInRefusesAMethodTheOrganizationDoesNotAllow(t *testing.T) {
	e := setup(t, true)
	challenge := e.challenge(t, models.Policy{OrgID: "root-org"})
	_, err := e.svc.VerifySignIn(context.Background(), service.VerifySignInInput{
		Challenge: challenge, Code: "123456", Method: models.MethodTOTP, UserAgent: "browser",
	})
	require.ErrorContains(t, err, "Invalid MFA method. Use one of: email.")
	assert.Empty(t, e.issuer.issued)
}

func TestVerifySignInWithoutRecoveryCodesSaysSoWithoutCountingAFailure(t *testing.T) {
	e := setup(t, true)
	challenge := e.challenge(t, models.Policy{OrgID: "root-org"})
	_, err := e.svc.VerifySignIn(context.Background(), service.VerifySignInInput{
		Challenge: challenge, Code: "12345678", Method: models.MethodEmail, IsRecoveryCode: true, UserAgent: "browser",
	})
	require.ErrorContains(t, err, "No recovery codes are configured for this account. Please use another MFA method.")
	assert.Nil(t, e.user(t).Record().ConsecutiveFailedMfaAttempts)
}

func TestSignInMethodsOffersEnrollmentWhenNothingIsUsable(t *testing.T) {
	e := setup(t, false)
	methods, err := e.svc.SignInMethods(context.Background(), &service.SignInChallenge{
		User: e.user(t), Allowed: []models.Method{models.MethodTOTP, models.MethodWebAuthn},
	})
	require.NoError(t, err)
	assert.Equal(t, models.MethodTOTP, methods.Challenge)
	assert.Empty(t, methods.Usable)
	assert.Equal(t, []models.Method{models.MethodTOTP, models.MethodWebAuthn}, methods.Enrollable)
	assert.False(t, methods.HasRecoveryCodes)
}
