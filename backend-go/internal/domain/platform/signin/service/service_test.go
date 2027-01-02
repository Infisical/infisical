package service_test

import (
	"context"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	instanceconfigmodels "github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	"github.com/infisical/api/internal/domain/platform/signin/service"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	useraccounttest "github.com/infisical/api/internal/domain/platform/useraccount/testing"
	sessionservice "github.com/infisical/api/internal/domain/platform/usersession/service"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/crypto/password"
	"github.com/infisical/api/internal/platform/crypto/srp"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	email     = "ada@example.com"
	plaintext = "correct horse battery staple"
)

type fakeSessions struct {
	issued []sessionservice.IssueUserTokensInput
}

func (f *fakeSessions) IssueUserTokens(_ context.Context, in *sessionservice.IssueUserTokensInput) (*sessionservice.UserTokens, error) {
	f.issued = append(f.issued, *in)
	return &sessionservice.UserTokens{Access: "access", Refresh: "refresh", TokenVersionID: "session"}, nil
}

type fakeOrgs struct{ admins map[string]bool }

func (f fakeOrgs) IsAdminOfAnyOrg(_ context.Context, userID string) (bool, error) {
	return f.admins[userID], nil
}

type fakeInstanceConfig struct {
	methods []instanceconfigmodels.LoginMethod
}

func (f *fakeInstanceConfig) GetLoginPolicy(context.Context) (instanceconfigmodels.LoginPolicy, error) {
	cfg := instanceconfigmodels.New(false)
	if f.methods != nil {
		if err := cfg.ChangeLoginMethods(f.methods); err != nil {
			return instanceconfigmodels.LoginPolicy{}, err
		}
	}
	return cfg.LoginPolicy(), nil
}

type fakeCaptcha struct {
	accept bool
	calls  int
}

func (f *fakeCaptcha) Verify(context.Context, string) (bool, error) {
	f.calls++
	return f.accept, nil
}

type harness struct {
	svc      *service.Service
	users    *useraccounttest.FakeStore
	sessions *fakeSessions
	orgs     fakeOrgs
	config   *fakeInstanceConfig
	captcha  *fakeCaptcha
	userID   string
}

func ptr[T any](v T) *T { return &v }

func newHarness(t *testing.T) *harness {
	t.Helper()
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	hash, err := password.HashBcrypt(plaintext, 4)
	require.NoError(t, err)
	h := &harness{
		users: useraccounttest.NewFakeStore(), sessions: &fakeSessions{}, orgs: fakeOrgs{admins: map[string]bool{}},
		config: &fakeInstanceConfig{}, captcha: &fakeCaptcha{}, userID: uuid.NewString(),
	}
	verifier := srp.GenerateVerifier(email, plaintext)
	h.users.Seed(usermodels.Record{
		ID: h.userID, Username: email, Email: ptr(email), HashedPassword: &hash, IsAccepted: ptr(true),
		IsEmailVerified: ptr(true), AuthMethods: []usermodels.AuthMethod{usermodels.AuthMethodEmail},
	}, usermodels.KeyMaterial{Salt: &verifier.Salt})
	h.users.SeedVerifier(h.userID, verifier.Verifier)
	h.svc = service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{
		Users: h.users, Sessions: h.sessions, Orgs: h.orgs, InstanceConfig: h.config,
		Captcha: &service.Captcha{Verifier: h.captcha, Secret: "captcha-secret"},
	})
	return h
}

func (h *harness) failedAttempts(t *testing.T) int {
	t.Helper()
	user, err := h.users.FindByID(context.Background(), h.userID, pgtx.Primary)
	require.NoError(t, err)
	return user.FailedPasswordAttempts()
}

// change rewrites the seeded user as another writer would have.
func (h *harness) change(t *testing.T, apply func(rec *usermodels.Record)) {
	t.Helper()
	user, err := h.users.FindByID(context.Background(), h.userID, pgtx.Primary)
	require.NoError(t, err)
	rec := user.Record()
	apply(&rec)
	salt := h.users.Srp(h.userID)
	profile, err := h.users.FindProfile(context.Background(), h.userID)
	require.NoError(t, err)
	h.users.Seed(rec, profile.Keys)
	if salt.Verifier != nil {
		h.users.SeedVerifier(h.userID, *salt.Verifier)
	}
}

func requireRefused(t *testing.T, err error, name, message string) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, 400, apiErr.Status)
	require.Equal(t, name, apiErr.Name)
	require.Equal(t, message, apiErr.Message)
}

func TestLogin(t *testing.T) {
	ctx := context.Background()
	login := func(h *harness, pass, captchaToken string) (*service.LoginResult, error) {
		return h.svc.Login(ctx, service.LoginInput{
			Email: "  ADA@example.com ", Password: pass, IP: "10.0.0.1", UserAgent: "cli", CaptchaToken: captchaToken,
		})
	}

	t.Run("a matching password signs the user in without an organization and resets the attempts", func(t *testing.T) {
		h := newHarness(t)
		_, err := login(h, "wrong", "")
		requireRefused(t, err, "BadRequest", "Invalid credentials")
		require.Equal(t, 1, h.failedAttempts(t))

		result, err := login(h, plaintext, "")
		require.NoError(t, err)
		require.Equal(t, "access", result.Access)
		require.Equal(t, "refresh", result.Refresh)
		require.Equal(t, h.userID, result.User.ID())
		require.Equal(t, []sessionservice.IssueUserTokensInput{
			{UserID: h.userID, IP: "10.0.0.1", UserAgent: "cli", AuthMethod: "email"},
		}, h.sessions.issued)
		require.Equal(t, 0, h.failedAttempts(t))
	})

	t.Run("refuses every account that cannot take a password with one answer", func(t *testing.T) {
		for name, apply := range map[string]func(rec *usermodels.Record){
			"no email auth":      func(rec *usermodels.Record) { rec.AuthMethods = []usermodels.AuthMethod{usermodels.AuthMethodGoogle} },
			"no password":        func(rec *usermodels.Record) { rec.HashedPassword = nil },
			"email not verified": func(rec *usermodels.Record) { rec.IsEmailVerified = ptr(false) },
			"another username":   func(rec *usermodels.Record) { rec.Username = "someone@example.com" },
		} {
			t.Run(name, func(t *testing.T) {
				h := newHarness(t)
				h.change(t, apply)
				_, err := login(h, plaintext, "")
				requireRefused(t, err, "BadRequest", "Invalid credentials")
				require.Empty(t, h.sessions.issued)
				require.Equal(t, 0, h.failedAttempts(t))
			})
		}
	})

	t.Run("email sign-in turned off by the instance stays open to org admins only", func(t *testing.T) {
		h := newHarness(t)
		h.config.methods = []instanceconfigmodels.LoginMethod{instanceconfigmodels.LoginMethodGoogle}
		_, err := login(h, plaintext, "")
		requireRefused(t, err, "BadRequest", "Invalid credentials")
		require.Empty(t, h.sessions.issued)

		h.orgs.admins[h.userID] = true
		_, err = login(h, plaintext, "")
		require.NoError(t, err)
	})

	t.Run("ten failed attempts require a captcha", func(t *testing.T) {
		h := newHarness(t)
		h.change(t, func(rec *usermodels.Record) { rec.ConsecutiveFailedPasswordAttempts = ptr(10) })

		_, err := login(h, plaintext, "")
		requireRefused(t, err, "Captcha Required", "Accomplish the required captcha by logging in via Web")
		_, err = login(h, plaintext, "solved")
		requireRefused(t, err, "Invalid Captcha", "Captcha verification failed. Please try again.")
		require.Empty(t, h.sessions.issued)
		require.Equal(t, 10, h.failedAttempts(t))

		h.captcha.accept = true
		_, err = login(h, plaintext, "solved")
		require.NoError(t, err)
		require.Equal(t, 0, h.failedAttempts(t))
	})

	t.Run("nine failed attempts need no captcha", func(t *testing.T) {
		h := newHarness(t)
		h.change(t, func(rec *usermodels.Record) { rec.ConsecutiveFailedPasswordAttempts = ptr(9) })
		_, err := login(h, plaintext, "")
		require.NoError(t, err)
		require.Equal(t, 0, h.captcha.calls)
	})
}

func TestGenerateServerPublicKey(t *testing.T) {
	ctx := context.Background()
	in := service.ServerPublicKeyInput{Email: email, ClientPublicKey: "client-public"}

	t.Run("stores the handshake and returns the salt", func(t *testing.T) {
		h := newHarness(t)
		key, err := h.svc.GenerateServerPublicKey(ctx, in)
		require.NoError(t, err)
		require.NotEmpty(t, key.ServerPublicKey)
		require.NotNil(t, key.Salt)
		stored := h.users.Srp(h.userID)
		require.Equal(t, "client-public", stored.ClientPublicKey)
		require.NotEmpty(t, stored.ServerPrivateKey)
	})

	t.Run("refuses an account that cannot take a password and stores nothing", func(t *testing.T) {
		for name, apply := range map[string]func(rec *usermodels.Record){
			"not accepted":  func(rec *usermodels.Record) { rec.IsAccepted = ptr(false) },
			"no email auth": func(rec *usermodels.Record) { rec.AuthMethods = []usermodels.AuthMethod{usermodels.AuthMethodGoogle} },
			"ghost":         func(rec *usermodels.Record) { rec.IsGhost = true },
		} {
			t.Run(name, func(t *testing.T) {
				h := newHarness(t)
				h.change(t, apply)
				_, err := h.svc.GenerateServerPublicKey(ctx, in)
				requireRefused(t, err, "BadRequest", "Invalid credentials")
				require.Empty(t, h.users.Srp(h.userID).ServerPrivateKey)
			})
		}
	})

	t.Run("a provider token stands in for email auth", func(t *testing.T) {
		h := newHarness(t)
		h.change(t, func(rec *usermodels.Record) { rec.AuthMethods = []usermodels.AuthMethod{usermodels.AuthMethodGoogle} })
		withToken := in
		withToken.ProviderAuthToken = "provider-token"
		_, err := h.svc.GenerateServerPublicKey(ctx, withToken)
		require.NoError(t, err)
	})

	t.Run("email sign-in turned off by the instance stays open to org admins only", func(t *testing.T) {
		h := newHarness(t)
		h.config.methods = []instanceconfigmodels.LoginMethod{instanceconfigmodels.LoginMethodGoogle}
		_, err := h.svc.GenerateServerPublicKey(ctx, in)
		requireRefused(t, err, "BadRequest", "Login with email is disabled by administrator.")
		require.Empty(t, h.users.Srp(h.userID).ServerPrivateKey)

		h.orgs.admins[h.userID] = true
		_, err = h.svc.GenerateServerPublicKey(ctx, in)
		require.NoError(t, err)
	})
}
