package service_test

import (
	"context"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/usersession/models"
	"github.com/infisical/api/internal/domain/platform/usersession/service"
	"github.com/infisical/api/internal/domain/platform/usersession/store"
	usersessiontest "github.com/infisical/api/internal/domain/platform/usersession/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeUsers map[string]*service.SessionUser

func (f fakeUsers) FindSessionUser(_ context.Context, userID string) (*service.SessionUser, error) {
	return f[userID], nil
}

type fakeOrgs struct {
	orgs        map[string]*service.Org
	memberships map[string]*service.Membership
	expiration  string
	refusal     error
	logins      []string
}

func (f *fakeOrgs) FindOrg(_ context.Context, orgID string) (*service.Org, error) {
	return f.orgs[orgID], nil
}

func (f *fakeOrgs) FindMembership(_ context.Context, userID, orgID string, _ bool) (*service.Membership, error) {
	return f.memberships[userID+":"+orgID], nil
}

func (f *fakeOrgs) UserTokenExpiration(context.Context, string) (string, error) {
	return f.expiration, nil
}

func (f *fakeOrgs) AssertSessionAllowed(context.Context, *service.SessionUser, *service.TokenClaims, string) error {
	return f.refusal
}

func (f *fakeOrgs) RecordUserLogin(_ context.Context, userID, orgID, authMethod string) error {
	f.logins = append(f.logins, userID+":"+orgID+":"+authMethod)
	return nil
}

type fakeRecentMfa struct{ cleared []string }

func (f *fakeRecentMfa) ClearRecentMfaAuth(_ context.Context, userID, sessionID string) error {
	f.cleared = append(f.cleared, userID+":"+sessionID)
	return nil
}

type harness struct {
	svc    *service.Service
	store  *usersessiontest.FakeStore
	orgs   *fakeOrgs
	mfa    *fakeRecentMfa
	users  fakeUsers
	userID string
	orgID  string
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	h := &harness{
		store: usersessiontest.NewFakeStore(), mfa: &fakeRecentMfa{}, users: fakeUsers{},
		userID: uuid.NewString(), orgID: uuid.NewString(),
	}
	h.users[h.userID] = &service.SessionUser{ID: h.userID, Email: "a@example.com", Username: "a@example.com", IsAccepted: true}
	h.orgs = &fakeOrgs{
		orgs:        map[string]*service.Org{h.orgID: {ID: h.orgID, Name: "Acme", RootOrgID: h.orgID, ParentOrgID: h.orgID}},
		memberships: map[string]*service.Membership{h.userID + ":" + h.orgID: {IsActive: true}},
		expiration:  "30d",
	}
	h.svc = service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: h.store, Grace: store.NewGraceCache(keystore.NewMemoryKeyStore()), Users: h.users, Orgs: h.orgs, RecentMfa: h.mfa,
		Config: service.Config{AuthSecret: "test-secret", AccessTokenLifetime: "10d", RefreshTokenLifetime: "90d"},
	})
	return h
}

func (h *harness) signIn(t *testing.T, orgID string) *service.UserTokens {
	t.Helper()
	tokens, err := h.svc.IssueUserTokens(context.Background(), &service.IssueUserTokensInput{
		UserID: h.userID, IP: "10.0.0.1", UserAgent: "cli", OrganizationID: orgID, AuthMethod: "email",
	})
	require.NoError(t, err)
	return tokens
}

func requireRefused(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, status, apiErr.Status)
	require.Equal(t, message, apiErr.Message)
	if name != "" {
		require.Equal(t, name, apiErr.Name)
	}
}

func TestIssueUserTokens(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)

	first := h.signIn(t, h.orgID)
	second := h.signIn(t, "")
	require.Equal(t, first.TokenVersionID, second.TokenVersionID, "the same device reuses its session")
	require.Equal(t, 1, h.store.Count())
	require.Equal(t, []string{h.userID + ":" + h.orgID + ":email"}, h.orgs.logins)
	require.Len(t, h.mfa.cleared, 2, "tokens without MFA forget the session's remembered proof")

	verified, err := h.svc.VerifyRefreshToken(ctx, first.Refresh, false)
	require.NoError(t, err)
	require.Equal(t, h.orgID, verified.Claims.OrganizationID)
	require.Equal(t, "email", verified.Claims.AuthMethod)
	require.False(t, verified.IsGraceHit)

	_, err = h.svc.VerifyRefreshToken(ctx, first.Access, false)
	requireRefused(t, err, 401, "InvalidToken", "The token provided is not a refresh token")
	_, err = h.svc.VerifyRefreshToken(ctx, "", false)
	requireRefused(t, err, 404, "AuthTokenNotFound", "Invalid token")
	_, err = h.svc.VerifyRefreshToken(ctx, "not-a-jwt", false)
	requireRefused(t, err, 403, "TokenError", "The provided access token is malformed. Please use a valid token or generate a new one and try again.")
}

func TestRefreshAccessToken(t *testing.T) {
	ctx := context.Background()

	refresh := func(h *harness, token string) (*service.RefreshedAccessToken, error) {
		verified, err := h.svc.VerifyRefreshToken(ctx, token, false)
		if err != nil {
			return nil, err
		}
		user, err := h.svc.AssertRefreshTokenAccess(ctx, &verified.Claims)
		if err != nil {
			return nil, err
		}
		return h.svc.RefreshAccessToken(ctx, verified, user)
	}

	t.Run("rotates the refresh token and lets the rotated one through during the grace window", func(t *testing.T) {
		h := newHarness(t)
		tokens := h.signIn(t, h.orgID)

		refreshed, err := refresh(h, tokens.Refresh)
		require.NoError(t, err)
		require.NotEmpty(t, refreshed.Token)
		require.NotEmpty(t, refreshed.RefreshToken)
		require.Equal(t, h.orgID, refreshed.OrganizationID)
		session, err := h.svc.FindSessionByID(ctx, tokens.TokenVersionID, pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, 2, session.RefreshVersion())
		require.Equal(t, 1, session.AccessVersion())

		retried, err := refresh(h, tokens.Refresh)
		require.NoError(t, err)
		require.NotEmpty(t, retried.Token)
		require.Empty(t, retried.RefreshToken, "a retry keeps the token the first response set")

		again, err := refresh(h, refreshed.RefreshToken)
		require.NoError(t, err)
		require.NotEmpty(t, again.RefreshToken)
	})

	t.Run("revokes the session when a token rotated away long ago is presented", func(t *testing.T) {
		h := newHarness(t)
		tokens := h.signIn(t, "")
		session, err := h.svc.FindSessionByID(ctx, tokens.TokenVersionID, pgtx.Primary)
		require.NoError(t, err)
		_, err = h.store.AdvanceRefreshVersion(ctx, models.Key{ID: session.ID(), UserID: h.userID}, 1)
		require.NoError(t, err)

		_, err = refresh(h, tokens.Refresh)
		requireRefused(t, err, 401, "TokenReuse", "Refresh token reuse detected. Session has been revoked for security.")
		require.Zero(t, h.store.Count())
		_, err = refresh(h, tokens.Refresh)
		requireRefused(t, err, 401, "InvalidToken", "Invalid token")
	})

	t.Run("refuses a user who can no longer hold the session and changes nothing", func(t *testing.T) {
		h := newHarness(t)
		tokens := h.signIn(t, h.orgID)

		h.users[h.userID].IsLocked = true
		_, err := refresh(h, tokens.Refresh)
		requireRefused(t, err, 401, "", "Account is locked")
		h.users[h.userID].IsLocked = false

		h.orgs.memberships[h.userID+":"+h.orgID].IsActive = false
		_, err = refresh(h, tokens.Refresh)
		requireRefused(t, err, 403, "", "User organization membership is inactive")
		delete(h.orgs.memberships, h.userID+":"+h.orgID)
		_, err = refresh(h, tokens.Refresh)
		requireRefused(t, err, 403, "", "User not member of organization")
		delete(h.orgs.orgs, h.orgID)
		_, err = refresh(h, tokens.Refresh)
		requireRefused(t, err, 401, "", "The organization with ID '"+h.orgID+"' no longer exists. Log in again.")

		h.users[h.userID].IsAccepted = false
		_, err = refresh(h, tokens.Refresh)
		requireRefused(t, err, 401, "InvalidToken", "Invalid token")

		session, err := h.svc.FindSessionByID(ctx, tokens.TokenVersionID, pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, 1, session.RefreshVersion())
		require.Equal(t, 1, session.AccessVersion())
	})

	t.Run("refuses a sub-organization outside the token's organization", func(t *testing.T) {
		h := newHarness(t)
		foreign := uuid.NewString()
		h.orgs.orgs[foreign] = &service.Org{ID: foreign, Name: "Other", RootOrgID: uuid.NewString(), ParentOrgID: foreign}
		_, err := h.svc.AssertRefreshTokenAccess(ctx, &service.RefreshTokenClaims{TokenClaims: service.TokenClaims{
			UserID: h.userID, OrganizationID: h.orgID, SubOrganizationID: foreign,
		}})
		requireRefused(t, err, 403, "", "Sub-organization does not belong to the token's organization")
		_, err = h.svc.AssertRefreshTokenAccess(ctx, &service.RefreshTokenClaims{TokenClaims: service.TokenClaims{
			UserID: h.userID, SubOrganizationID: foreign,
		}})
		requireRefused(t, err, 401, "", "Invalid token")
	})
}

func TestLogoutAndRevocation(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	tokens := h.signIn(t, "")
	key := models.Key{ID: tokens.TokenVersionID, UserID: h.userID}

	_, err := h.svc.AssertSessionFresh(ctx, key, 1, pgtx.Primary)
	require.NoError(t, err)

	require.NoError(t, h.svc.Logout(ctx, tokens.Refresh))
	_, err = h.svc.AssertSessionFresh(ctx, key, 1, pgtx.Primary)
	requireRefused(t, err, 401, "InvalidToken", "Your session is no longer valid, please re-authenticate")
	require.Equal(t, 1, h.store.Count(), "logout keeps the session row")

	revoked, err := h.svc.RevokeSession(ctx, models.Key{ID: key.ID, UserID: uuid.NewString()})
	require.NoError(t, err)
	require.False(t, revoked)
	require.Equal(t, 1, h.store.Count())

	revoked, err = h.svc.RevokeSession(ctx, key)
	require.NoError(t, err)
	require.True(t, revoked)

	h.signIn(t, "")
	sessions, total, err := h.svc.ListSessions(ctx, h.userID, store.Page{Limit: 20})
	require.NoError(t, err)
	require.Equal(t, 1, total)
	require.Len(t, sessions, 1)
	require.NoError(t, h.svc.RevokeAllSessions(ctx, h.userID))
	require.Zero(t, h.store.Count())
}
