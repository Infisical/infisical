// Package service issues, refreshes and revokes user sessions.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/usersession/models"
	"github.com/infisical/api/internal/domain/platform/usersession/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	invalidTokenName = "InvalidToken"
	// A session's lastUsed is only as precise as this, so that a busy session is not written on every request.
	lastUsedResolution = 5 * time.Minute
)

// SessionUser is what a session needs to know about its user.
type SessionUser struct {
	ID         string
	Email      string
	Username   string
	IsAccepted bool
	IsLocked   bool
}

type Users interface {
	FindSessionUser(ctx context.Context, userID string) (*SessionUser, error)
}

type Org struct {
	ID          string
	Name        string
	RootOrgID   string
	ParentOrgID string
}

type Membership struct {
	IsActive bool
}

// Orgs is what sessions need from Organizations and Access Control.
type Orgs interface {
	FindOrg(ctx context.Context, orgID string) (*Org, error)
	// FindMembership is the user's direct or group membership. anyStatus includes invitations.
	FindMembership(ctx context.Context, userID, orgID string, anyStatus bool) (*Membership, error)
	// UserTokenExpiration is how long the org lets a user's tokens live ("30d").
	UserTokenExpiration(ctx context.Context, orgID string) (string, error)
	// AssertSessionAllowed refuses a session the org's sign-in policy no longer lets in.
	AssertSessionAllowed(ctx context.Context, user *SessionUser, claims *TokenClaims, orgID string) error
	RecordUserLogin(ctx context.Context, userID, orgID, authMethod string) error
}

// RecentMfa forgets the MFA proof remembered for a session.
type RecentMfa interface {
	ClearRecentMfaAuth(ctx context.Context, userID, sessionID string) error
}

type Config struct {
	AuthSecret           string
	AccessTokenLifetime  string
	RefreshTokenLifetime string
}

type Deps struct {
	Store     store.Store
	Grace     store.GraceCache
	Users     Users
	Orgs      Orgs
	RecentMfa RecentMfa
	Config    Config
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
	now    func() time.Time
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps, now: time.Now}
}

func sessionNoLongerValid() error {
	return errutil.Unauthorized("Your session is no longer valid, please re-authenticate").WithName(invalidTokenName)
}

func invalidToken(message string) error {
	return errutil.Unauthorized("%s", message).WithName(invalidTokenName)
}

// VerifiedRefreshToken is a refresh token the session accepts. IsGraceHit marks a token that was
// already rotated moments ago: it still yields an access token, but no new refresh token.
type VerifiedRefreshToken struct {
	Claims     RefreshTokenClaims
	Session    *models.Session
	IsGraceHit bool
}

// VerifyRefreshToken refuses a token that is not the session's current refresh token. Presenting a
// token rotated away longer ago than the grace window revokes the session: it has leaked.
func (s *Service) VerifyRefreshToken(ctx context.Context, refreshToken string, allowOAuthClientToken bool) (*VerifiedRefreshToken, error) {
	if refreshToken == "" {
		return nil, errutil.NotFound("Invalid token").WithName("AuthTokenNotFound")
	}
	payload, err := s.parseToken(refreshToken)
	if err != nil {
		return nil, err
	}
	if payload.AuthTokenType != tokenTypeRefresh {
		return nil, invalidToken("The token provided is not a refresh token")
	}
	if payload.OAuthClientID != "" && !allowOAuthClientToken {
		return nil, invalidToken("This refresh token can only be used at the OAuth token endpoint")
	}
	claims := RefreshTokenClaims{
		TokenClaims: TokenClaims{
			AuthMethod: payload.AuthMethod, UserID: payload.UserID, TokenVersionID: payload.TokenVersionID,
			OrganizationID: payload.OrganizationID, SubOrganizationID: payload.SubOrganizationID,
			IssuingRootOrgID: payload.IssuingRootOrgID, IsMfaVerified: payload.IsMfaVerified,
			MfaMethod: payload.MfaMethod, IdpMfaOrgID: payload.IdpMfaOrgID,
		},
		RefreshVersion: payload.RefreshVersion,
		OAuthClientID:  payload.OAuthClientID,
	}

	key := models.Key{ID: claims.TokenVersionID, UserID: claims.UserID}
	// The primary, so a rotation that just committed is seen.
	session, err := s.deps.Store.FindByID(ctx, key, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if session == nil {
		return nil, invalidToken("Invalid token")
	}
	if session.IsCurrentRefreshVersion(claims.RefreshVersion) {
		return &VerifiedRefreshToken{Claims: claims, Session: session}, nil
	}

	graceAccessVersion, found, err := s.deps.Grace.FindAccessVersion(ctx, session.ID(), claims.RefreshVersion)
	if err != nil {
		return nil, err
	}
	if found {
		if !session.AcceptsAccessVersion(graceAccessVersion) {
			return nil, sessionNoLongerValid()
		}
		return &VerifiedRefreshToken{Claims: claims, Session: session, IsGraceHit: true}, nil
	}
	if _, err := s.deps.Store.Delete(ctx, key); err != nil {
		return nil, err
	}
	return nil, errutil.Unauthorized("Refresh token reuse detected. Session has been revoked for security.").WithName("TokenReuse")
}

// AssertRefreshTokenAccess checks the user may still hold a session in the token's organization.
func (s *Service) AssertRefreshTokenAccess(ctx context.Context, claims *RefreshTokenClaims) (*SessionUser, error) {
	user, err := s.deps.Users.FindSessionUser(ctx, claims.UserID)
	if err != nil {
		return nil, err
	}
	if user == nil || !user.IsAccepted {
		return nil, invalidToken("Invalid token")
	}
	if user.IsLocked {
		return nil, errutil.Unauthorized("Account is locked")
	}
	if err := s.assertOrgScope(ctx, user.ID, claims.OrganizationID, claims.SubOrganizationID); err != nil {
		return nil, err
	}
	return user, nil
}

// AssertSessionFresh refuses an access token whose session was logged out or whose user can no longer sign in.
func (s *Service) AssertSessionFresh(ctx context.Context, key models.Key, accessVersion int, from pgtx.ReadFrom) (*SessionUser, error) {
	session, err := s.deps.Store.FindByID(ctx, key, from)
	if err != nil {
		return nil, err
	}
	if session == nil || !session.AcceptsAccessVersion(accessVersion) {
		return nil, sessionNoLongerValid()
	}
	user, err := s.deps.Users.FindSessionUser(ctx, session.UserID())
	if err != nil {
		return nil, err
	}
	if user == nil || !user.IsAccepted {
		return nil, sessionNoLongerValid()
	}
	if user.IsLocked {
		return nil, errutil.Unauthorized("Account is locked")
	}
	return user, nil
}

func (s *Service) assertActiveMembership(ctx context.Context, userID, orgID string, anyStatus bool) error {
	membership, err := s.deps.Orgs.FindMembership(ctx, userID, orgID, anyStatus)
	if err != nil {
		return err
	}
	if membership == nil {
		return errutil.Forbidden("User not member of organization")
	}
	if !membership.IsActive {
		return errutil.Forbidden("User organization membership is inactive")
	}
	return nil
}

func (s *Service) assertOrgScope(ctx context.Context, userID, organizationID, subOrganizationID string) error {
	if organizationID == "" {
		if subOrganizationID != "" {
			return errutil.Unauthorized("Invalid token")
		}
		return nil
	}
	if subOrganizationID == "" {
		org, err := s.deps.Orgs.FindOrg(ctx, organizationID)
		if err != nil {
			return err
		}
		if org == nil {
			return errutil.Unauthorized("The organization with ID '%s' no longer exists. Log in again.", organizationID)
		}
		return s.assertActiveMembership(ctx, userID, organizationID, false)
	}

	subOrg, err := s.deps.Orgs.FindOrg(ctx, subOrganizationID)
	if err != nil {
		return err
	}
	if subOrg == nil {
		return errutil.Unauthorized("The sub-organization with ID '%s' no longer exists. Log in again.", subOrganizationID)
	}
	if subOrg.RootOrgID != organizationID || subOrg.ID == organizationID {
		return errutil.Forbidden("Sub-organization does not belong to the token's organization")
	}
	if err := s.assertActiveMembership(ctx, userID, organizationID, true); err != nil {
		return err
	}
	return s.assertActiveMembership(ctx, userID, subOrg.ID, false)
}

// rotateRefreshToken moves the session to its next refresh version and signs the token for it. It
// returns "" when a concurrent request rotated first; that request's token is the one the client keeps.
func (s *Service) rotateRefreshToken(ctx context.Context, claims *RefreshTokenClaims, session *models.Session) (string, error) {
	grace := store.RefreshGrace{SessionID: session.ID(), RefreshVersion: session.RefreshVersion(), AccessVersion: session.AccessVersion()}
	settle := func() {
		if err := s.deps.Grace.Settle(ctx, grace); err != nil {
			s.logger.WarnContext(ctx, "Failed to shorten the refresh token grace entry", "sessionId", session.ID(), "error", err)
		}
	}
	// Written before the rotation so a retry that races it finds the entry.
	if err := s.deps.Grace.HoldPending(ctx, grace); err != nil {
		return "", err
	}
	key := models.Key{ID: session.ID(), UserID: claims.UserID}
	updated, err := s.deps.Store.AdvanceRefreshVersion(ctx, key, session.RefreshVersion())
	if err != nil {
		return "", err
	}
	settle()
	if updated == nil {
		current, err := s.deps.Store.FindByID(ctx, key, pgtx.Primary)
		if err != nil {
			return "", err
		}
		if current == nil || current.AccessVersion() != session.AccessVersion() {
			return "", sessionNoLongerValid()
		}
		return "", nil
	}

	lifetime := s.deps.Config.RefreshTokenLifetime
	if claims.OrganizationID != "" {
		if lifetime, err = s.deps.Orgs.UserTokenExpiration(ctx, claims.OrganizationID); err != nil {
			return "", err
		}
	}
	tokenClaims := claims.TokenClaims
	tokenClaims.TokenVersionID = updated.ID()
	return s.signSessionToken(tokenClaims, tokenTypeRefresh, TokenSigning{Version: updated.RefreshVersion(), ExpiresIn: lifetime}, nil)
}

type RefreshedAccessToken struct {
	Token string
	// RefreshToken is empty when the presented token was not rotated by this request.
	RefreshToken      string
	OrganizationID    string
	SubOrganizationID string
}

// RefreshAccessToken issues an access token for a verified refresh token, rotating the refresh token.
func (s *Service) RefreshAccessToken(ctx context.Context, verified *VerifiedRefreshToken, user *SessionUser) (*RefreshedAccessToken, error) {
	claims := &verified.Claims
	newRefreshToken := ""
	if !verified.IsGraceHit {
		var err error
		if newRefreshToken, err = s.rotateRefreshToken(ctx, claims, verified.Session); err != nil {
			return nil, err
		}
	}

	lifetime := s.deps.Config.AccessTokenLifetime
	if claims.OrganizationID != "" {
		orgID := claims.OrganizationID
		if claims.SubOrganizationID != "" {
			orgID = claims.SubOrganizationID
		}
		if err := s.deps.Orgs.AssertSessionAllowed(ctx, user, &claims.TokenClaims, orgID); err != nil {
			return nil, err
		}
		orgLifetime, err := s.deps.Orgs.UserTokenExpiration(ctx, orgID)
		if err != nil {
			return nil, err
		}
		lifetime = shorterLifetime(lifetime, orgLifetime)
	}

	tokenClaims := claims.TokenClaims
	tokenClaims.TokenVersionID = verified.Session.ID()
	token, err := s.signSessionToken(tokenClaims, tokenTypeAccess, TokenSigning{Version: verified.Session.AccessVersion(), ExpiresIn: lifetime}, nil)
	if err != nil {
		return nil, err
	}
	return &RefreshedAccessToken{
		Token: token, RefreshToken: newRefreshToken,
		OrganizationID: claims.OrganizationID, SubOrganizationID: claims.SubOrganizationID,
	}, nil
}

func (s *Service) FindOrCreateSession(ctx context.Context, device models.Device) (*models.Session, error) {
	session, err := s.deps.Store.FindByDevice(ctx, device)
	if err != nil || session != nil {
		return session, err
	}
	return s.deps.Store.Insert(ctx, device)
}

func (s *Service) CreateSession(ctx context.Context, device models.Device) (*models.Session, error) {
	return s.deps.Store.Insert(ctx, device)
}

func (s *Service) FindSession(ctx context.Context, key models.Key, from pgtx.ReadFrom) (*models.Session, error) {
	return s.deps.Store.FindByID(ctx, key, from)
}

func (s *Service) FindSessionByID(ctx context.Context, sessionID string, from pgtx.ReadFrom) (*models.Session, error) {
	return s.deps.Store.FindByIDForAnyUser(ctx, sessionID, from)
}

func (s *Service) PageSessionsByDevice(ctx context.Context, device models.Device, afterID string, limit int) ([]*models.Session, error) {
	return s.deps.Store.PageByDevice(ctx, device, afterID, limit)
}

func (s *Service) ListSessions(ctx context.Context, userID string, page store.Page) ([]*models.Session, int, error) {
	return s.deps.Store.PageByUser(ctx, userID, page)
}

// Logout refuses every token the session has issued; the session row stays for the next sign-in.
func (s *Service) Logout(ctx context.Context, refreshToken string) error {
	verified, err := s.VerifyRefreshToken(ctx, refreshToken, false)
	if err != nil {
		return err
	}
	_, err = s.deps.Store.BumpVersions(ctx, models.Key{ID: verified.Claims.TokenVersionID, UserID: verified.Claims.UserID})
	return err
}

// RevokeSession reports whether the user had that session.
func (s *Service) RevokeSession(ctx context.Context, key models.Key) (bool, error) {
	deleted, err := s.deps.Store.Delete(ctx, key)
	return deleted > 0, err
}

func (s *Service) RevokeAllSessions(ctx context.Context, userID string) error {
	return s.deps.Store.DeleteByUser(ctx, userID)
}

func (s *Service) RevokeSessionsByUserAgent(ctx context.Context, userAgent string) error {
	return s.deps.Store.DeleteByUserAgent(ctx, userAgent)
}

func (s *Service) MarkSessionUsed(ctx context.Context, sessionID string, lastUsed time.Time) error {
	staleBefore := s.now().Add(-lastUsedResolution)
	if !lastUsed.Before(staleBefore) {
		return nil
	}
	return s.deps.Store.MarkUsed(ctx, sessionID, staleBefore)
}

type UserTokens struct {
	Access         string
	Refresh        string
	TokenVersionID string
}

// IssueSessionTokens signs the access and refresh tokens of a session, no longer lived than the
// claims' organization allows.
func (s *Service) IssueSessionTokens(ctx context.Context, session *models.Session, claims TokenClaims) (*UserTokens, error) {
	accessLifetime, refreshLifetime := s.deps.Config.AccessTokenLifetime, s.deps.Config.RefreshTokenLifetime
	if claims.OrganizationID != "" {
		orgLifetime, err := s.deps.Orgs.UserTokenExpiration(ctx, claims.OrganizationID)
		if err != nil {
			return nil, err
		}
		accessLifetime, refreshLifetime = shorterLifetime(accessLifetime, orgLifetime), orgLifetime
	}
	access, err := s.signSessionToken(claims, tokenTypeAccess, TokenSigning{Version: session.AccessVersion(), ExpiresIn: accessLifetime}, nil)
	if err != nil {
		return nil, err
	}
	refresh, err := s.signSessionToken(claims, tokenTypeRefresh, TokenSigning{Version: session.RefreshVersion(), ExpiresIn: refreshLifetime}, nil)
	if err != nil {
		return nil, err
	}
	return &UserTokens{Access: access, Refresh: refresh, TokenVersionID: session.ID()}, nil
}

// IssueDelegatedTokens signs tokens for an OAuth client. refresh is nil when the grant has no refresh token.
func (s *Service) IssueDelegatedTokens(claims *DelegatedClaims, access TokenSigning, refresh *TokenSigning) (accessToken, refreshToken string, err error) {
	if accessToken, err = s.signDelegatedToken(claims, tokenTypeAccess, access); err != nil {
		return "", "", err
	}
	if refresh != nil {
		if refreshToken, err = s.signDelegatedToken(claims, tokenTypeRefresh, *refresh); err != nil {
			return "", "", err
		}
	}
	return accessToken, refreshToken, nil
}

type IssueUserTokensInput struct {
	UserID            string
	IP                string
	UserAgent         string
	OrganizationID    string
	SubOrganizationID string
	AuthMethod        string
	IssuingRootOrgID  string
	IsMfaVerified     bool
	MfaMethod         string
	IdpMfaOrgID       string
}

// IssueUserTokens signs a user in on a device: it reuses the device's session, forgets an MFA proof
// the new tokens do not carry, and records the login on the organization membership.
func (s *Service) IssueUserTokens(ctx context.Context, in *IssueUserTokensInput) (*UserTokens, error) {
	session, err := s.FindOrCreateSession(ctx, models.Device{UserID: in.UserID, IP: in.IP, UserAgent: in.UserAgent})
	if err != nil {
		return nil, err
	}
	if !in.IsMfaVerified {
		if err := s.deps.RecentMfa.ClearRecentMfaAuth(ctx, in.UserID, session.ID()); err != nil {
			return nil, err
		}
	}
	if in.OrganizationID != "" {
		if err := s.deps.Orgs.RecordUserLogin(ctx, in.UserID, in.OrganizationID, in.AuthMethod); err != nil {
			return nil, err
		}
	}
	return s.IssueSessionTokens(ctx, session, TokenClaims{
		AuthMethod: in.AuthMethod, UserID: in.UserID, TokenVersionID: session.ID(),
		OrganizationID: in.OrganizationID, SubOrganizationID: in.SubOrganizationID,
		IssuingRootOrgID: in.IssuingRootOrgID, IsMfaVerified: in.IsMfaVerified,
		MfaMethod: in.MfaMethod, IdpMfaOrgID: in.IdpMfaOrgID,
	})
}
