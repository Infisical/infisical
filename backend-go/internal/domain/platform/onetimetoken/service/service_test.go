package service_test

import (
	"context"
	"regexp"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/onetimetoken/models"
	"github.com/infisical/api/internal/domain/platform/onetimetoken/service"
	"github.com/infisical/api/internal/domain/platform/onetimetoken/store"
	onetimetokentest "github.com/infisical/api/internal/domain/platform/onetimetoken/testing"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type harness struct {
	svc    *service.Service
	tokens *onetimetokentest.FakeStore
	otps   store.SignupOTPCache
	now    time.Time
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	h := &harness{tokens: onetimetokentest.NewFakeStore(), now: time.Now()}
	h.otps = store.NewSignupOTPCache(keystore.NewMemoryKeyStoreWithClock(func() time.Time { return h.now }))
	h.svc = service.New(&service.Deps{
		Store:      h.tokens,
		Tx:         pgtx.NewInMemoryRunner(service.Stores{Tokens: h.tokens}, h.tokens.Snapshot),
		SignupOTPs: h.otps,
		Config:     service.Config{AuthSecret: "auth-secret", SaltRounds: 4, SignupOTPLifetime: 5 * time.Minute},
		Now:        func() time.Time { return h.now },
	})
	return h
}

func requireRefused(t *testing.T, err error, status int, name string) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, status, apiErr.Status)
	require.Equal(t, name, apiErr.Name)
	require.Equal(t, "Invalid token", apiErr.Message)
}

func wrongCode(code string) string {
	if code == "100000" {
		return "100001"
	}
	return "100000"
}

func TestIssueAndConsume(t *testing.T) {
	ctx := context.Background()

	t.Run("a matching code consumes the token once", func(t *testing.T) {
		h := newHarness(t)
		key := models.Key{Type: models.TokenTypeEmailMFA, UserID: uuid.NewString()}
		code, err := h.svc.Issue(ctx, service.IssueInput{Type: key.Type, UserID: key.UserID})
		require.NoError(t, err)
		require.Regexp(t, regexp.MustCompile(`^[1-9]\d{5}$`), code)

		stored := h.tokens.All()
		require.Len(t, stored, 1)
		require.NotEqual(t, code, stored[0].TokenHash)
		require.Equal(t, 3, *stored[0].TriesLeft)
		require.Equal(t, h.now.Add(5*time.Minute), stored[0].ExpiresAt)

		token, err := h.svc.Consume(ctx, key, code)
		require.NoError(t, err)
		require.Equal(t, stored[0].ID, token.Record().ID)
		require.Empty(t, h.tokens.All())

		_, err = h.svc.Consume(ctx, key, code)
		requireRefused(t, err, 400, "BadRequest")
	})

	t.Run("a link token is hex and keeps its alias and payload", func(t *testing.T) {
		h := newHarness(t)
		alias, payload := "alias", "payload"
		in := service.IssueInput{Type: models.TokenTypePasswordReset, UserID: uuid.NewString(), AliasID: &alias, Payload: &payload}
		code, err := h.svc.Issue(ctx, in)
		require.NoError(t, err)
		require.Regexp(t, regexp.MustCompile(`^[0-9a-f]{64}$`), code)
		token, err := h.svc.Consume(ctx, models.Key{Type: in.Type, UserID: in.UserID}, code)
		require.NoError(t, err)
		require.Equal(t, alias, *token.Record().AliasID)
		require.Equal(t, payload, *token.Record().Payload)
		require.Nil(t, token.Record().TriesLeft)
	})

	t.Run("issuing again replaces the earlier token", func(t *testing.T) {
		h := newHarness(t)
		in := service.IssueInput{Type: models.TokenTypeEmailVerification, UserID: uuid.NewString()}
		key := models.Key{Type: in.Type, UserID: in.UserID}
		first, err := h.svc.Issue(ctx, in)
		require.NoError(t, err)
		second, err := h.svc.Issue(ctx, in)
		require.NoError(t, err)
		require.Len(t, h.tokens.All(), 1)
		if first != second {
			_, err = h.svc.Consume(ctx, key, first)
			requireRefused(t, err, 400, "BadRequest")
		}
		_, err = h.svc.Consume(ctx, key, second)
		require.NoError(t, err)
	})

	t.Run("wrong codes use up the tries, then the token is gone", func(t *testing.T) {
		h := newHarness(t)
		key := models.Key{Type: models.TokenTypeEmailMFA, UserID: uuid.NewString()}
		code, err := h.svc.Issue(ctx, service.IssueInput{Type: key.Type, UserID: key.UserID})
		require.NoError(t, err)
		for _, triesLeft := range []int{2, 1} {
			_, err = h.svc.Consume(ctx, key, wrongCode(code))
			requireRefused(t, err, 400, "BadRequest")
			require.Equal(t, triesLeft, *h.tokens.All()[0].TriesLeft)
		}
		_, err = h.svc.Consume(ctx, key, wrongCode(code))
		requireRefused(t, err, 400, "BadRequest")
		require.Empty(t, h.tokens.All())
		_, err = h.svc.Consume(ctx, key, code)
		requireRefused(t, err, 400, "BadRequest")
	})

	t.Run("a wrong code leaves an uncounted token in place", func(t *testing.T) {
		h := newHarness(t)
		key := models.Key{Type: models.TokenTypePasswordSetup, UserID: uuid.NewString()}
		code, err := h.svc.Issue(ctx, service.IssueInput{Type: key.Type, UserID: key.UserID})
		require.NoError(t, err)
		before := h.tokens.All()
		_, err = h.svc.Consume(ctx, key, "wrong")
		requireRefused(t, err, 400, "BadRequest")
		require.Equal(t, before, h.tokens.All())
		_, err = h.svc.Consume(ctx, key, code)
		require.NoError(t, err)
	})

	t.Run("an expired token is refused and deleted", func(t *testing.T) {
		h := newHarness(t)
		key := models.Key{Type: models.TokenTypeEmailMFA, UserID: uuid.NewString()}
		code, err := h.svc.Issue(ctx, service.IssueInput{Type: key.Type, UserID: key.UserID})
		require.NoError(t, err)
		h.now = h.now.Add(5*time.Minute + time.Second)
		_, err = h.svc.Consume(ctx, key, code)
		requireRefused(t, err, 400, "BadRequest")
		require.Empty(t, h.tokens.All())
	})

	t.Run("a token belongs to its organization", func(t *testing.T) {
		h := newHarness(t)
		in := service.IssueInput{Type: models.TokenTypeOrgInvitation, UserID: uuid.NewString(), OrgID: uuid.NewString()}
		code, err := h.svc.Issue(ctx, in)
		require.NoError(t, err)
		_, err = h.svc.Consume(ctx, models.Key{Type: in.Type, UserID: in.UserID, OrgID: uuid.NewString()}, code)
		requireRefused(t, err, 400, "BadRequest")
		require.Len(t, h.tokens.All(), 1)
		_, err = h.svc.Consume(ctx, models.Key{Type: in.Type, UserID: in.UserID, OrgID: in.OrgID}, code)
		require.NoError(t, err)
	})
}

func TestIssueMany(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	orgID := uuid.NewString()
	inputs := []service.IssueInput{
		{Type: models.TokenTypeOrgInvitation, UserID: uuid.NewString(), OrgID: orgID},
		{Type: models.TokenTypeOrgInvitation, UserID: uuid.NewString(), OrgID: orgID},
	}
	_, err := h.svc.Issue(ctx, inputs[0])
	require.NoError(t, err)

	issued, err := h.svc.IssueMany(ctx, inputs)
	require.NoError(t, err)
	require.Len(t, issued, 2)
	require.Len(t, h.tokens.All(), 2)
	for i, token := range issued {
		require.Equal(t, inputs[i].UserID, token.UserID)
		require.Equal(t, orgID, token.OrgID)
		_, err := h.svc.Consume(ctx, models.Key{Type: models.TokenTypeOrgInvitation, UserID: token.UserID, OrgID: orgID}, token.Code)
		require.NoError(t, err)
	}
	require.Empty(t, h.tokens.All())
}

func TestEmailSignupOTP(t *testing.T) {
	ctx := context.Background()
	const email = "new@example.com"
	issue := func(t *testing.T, h *harness) string {
		t.Helper()
		code, err := h.svc.IssueEmailSignupOTP(ctx, h.svc.HashEmail(email))
		require.NoError(t, err)
		require.Regexp(t, regexp.MustCompile(`^[1-9]\d{5}$`), code)
		return code
	}

	t.Run("a matching code is consumed once", func(t *testing.T) {
		h := newHarness(t)
		code := issue(t, h)
		requireRefused(t, h.svc.ConsumeEmailSignupOTP(ctx, "other@example.com", code), 401, "InvalidToken")
		require.NoError(t, h.svc.ConsumeEmailSignupOTP(ctx, email, code))
		requireRefused(t, h.svc.ConsumeEmailSignupOTP(ctx, email, code), 401, "InvalidToken")
	})

	t.Run("three wrong guesses delete the code", func(t *testing.T) {
		h := newHarness(t)
		code := issue(t, h)
		for _, triesLeft := range []int{2, 1} {
			requireRefused(t, h.svc.ConsumeEmailSignupOTP(ctx, email, wrongCode(code)), 401, "InvalidToken")
			otp, err := h.otps.Find(ctx, h.svc.HashEmail(email))
			require.NoError(t, err)
			require.Equal(t, triesLeft, otp.TriesLeft)
		}
		requireRefused(t, h.svc.ConsumeEmailSignupOTP(ctx, email, wrongCode(code)), 401, "InvalidToken")
		requireRefused(t, h.svc.ConsumeEmailSignupOTP(ctx, email, code), 401, "InvalidToken")
	})

	t.Run("a wrong guess does not extend the code's life", func(t *testing.T) {
		h := newHarness(t)
		code := issue(t, h)
		h.now = h.now.Add(4 * time.Minute)
		requireRefused(t, h.svc.ConsumeEmailSignupOTP(ctx, email, wrongCode(code)), 401, "InvalidToken")
		h.now = h.now.Add(61 * time.Second)
		requireRefused(t, h.svc.ConsumeEmailSignupOTP(ctx, email, code), 401, "InvalidToken")
	})
}
