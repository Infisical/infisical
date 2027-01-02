// Package handler exposes user sessions over HTTP.
// Spec: backend/src/domains/platform/user-accounts/ce/router/session-router.ts.
package handler

import (
	"context"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/usersession/models"
	"github.com/infisical/api/internal/domain/platform/usersession/service"
	"github.com/infisical/api/internal/domain/platform/usersession/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	refreshTokenCookie      = "jid"
	assumedPrivilegesCookie = "infisical-project-assume-privileges"
	authOriginDomainCookie  = "aod"
)

type Handler struct {
	logger        *slog.Logger
	svc           *service.Service
	secureCookies bool
}

func New(logger *slog.Logger, svc *service.Service, secureCookies bool) *Handler {
	return &Handler{logger: logger, svc: svc, secureCookies: secureCookies}
}

// SetRefreshTokenCookie hands the browser its refresh token; sign-in routes share it.
func SetRefreshTokenCookie(w http.ResponseWriter, refreshToken string, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name: refreshTokenCookie, Value: refreshToken, Path: "/api",
		HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: secure,
	})
}

// ClearAssumedPrivilegesCookie ends any project privilege assumption a previous session left behind.
func ClearAssumedPrivilegesCookie(w http.ResponseWriter, secure bool) {
	expireCookie(w, assumedPrivilegesCookie, true, http.SameSiteStrictMode, secure)
}

// SetAuthOriginDomainCookie records the site the user last signed in on, shared across its
// subdomains so a cloud deployment can send the user back there. Cloud only: callers skip it otherwise.
func SetAuthOriginDomainCookie(w http.ResponseWriter, siteURL string, secure bool) {
	parsed, err := url.Parse(siteURL)
	if err != nil || parsed.Hostname() == "" {
		return
	}
	// app.infisical.com is shared as .infisical.com.
	domain := "." + parsed.Hostname()
	if parts := strings.Split(parsed.Hostname(), "."); len(parts) >= 2 {
		domain = "." + strings.Join(parts[len(parts)-2:], ".")
	}
	http.SetCookie(w, &http.Cookie{
		Name: authOriginDomainCookie, Value: siteURL, Domain: domain, Path: "/",
		SameSite: http.SameSiteStrictMode, Secure: secure,
	})
}

func expireCookie(w http.ResponseWriter, name string, httpOnly bool, sameSite http.SameSite, secure bool) {
	http.SetCookie(w, &http.Cookie{
		Name: name, Value: "", Path: "/api", MaxAge: -1,
		HttpOnly: httpOnly, SameSite: sameSite, Secure: secure,
	})
}

func (h *Handler) clearRefreshTokenCookie(w http.ResponseWriter) {
	expireCookie(w, refreshTokenCookie, true, http.SameSiteStrictMode, h.secureCookies)
}

func refreshTokenFrom(r *http.Request) string {
	cookie, err := r.Cookie(refreshTokenCookie)
	if err != nil {
		return ""
	}
	return cookie.Value
}

// Session is the wire shape (AuthTokenSessionsSchema).
type Session struct {
	ID             string    `json:"id"`
	IP             string    `json:"ip"`
	UserAgent      *string   `json:"userAgent"`
	RefreshVersion int       `json:"refreshVersion"`
	AccessVersion  int       `json:"accessVersion"`
	LastUsed       time.Time `json:"lastUsed"`
	CreatedAt      time.Time `json:"createdAt"`
	UpdatedAt      time.Time `json:"updatedAt"`
	UserID         string    `json:"userId"`
}

func toSession(session *models.Session) Session {
	rec := session.Record()
	return Session{
		ID: rec.ID, IP: rec.IP, UserAgent: rec.UserAgent, RefreshVersion: rec.RefreshVersion,
		AccessVersion: rec.AccessVersion, LastUsed: rec.LastUsed, CreatedAt: rec.CreatedAt,
		UpdatedAt: rec.UpdatedAt, UserID: rec.UserID,
	}
}

type (
	messageRes struct {
		Message string `json:"message"`
	}
	refreshRes struct {
		Token             string `json:"token"`
		RefreshToken      string `json:"refreshToken,omitempty"`
		OrganizationID    string `json:"organizationId,omitempty"`
		SubOrganizationID string `json:"subOrganizationId,omitempty"`
	}

	listReq struct {
		Offset int `query:"offset" default:"0" validate:"min=0,max=100000" doc:"The offset to start from."`
		Limit  int `query:"limit" default:"20" validate:"min=1,max=100" doc:"The number of sessions to return."`
	}
	listRes struct {
		Sessions   []Session `json:"sessions"`
		TotalCount int       `json:"totalCount"`
	}
	revokeReq struct {
		SessionID string `path:"sessionId"`
	}
)

// RegisterAuth mounts logout, checkAuth and token; the caller supplies the /api/v1/auth prefix.
func (h *Handler) RegisterAuth(r *route.Router) {
	route.Register(r, route.Route[route.Empty, messageRes]{
		Method: http.MethodPost, Path: "/logout",
		OperationID: "logout", Hidden: true, RateLimit: route.AuthLimit,
		Handler: func(ctx context.Context, _ *route.Empty) (*messageRes, error) {
			w := route.ResponseWriter(ctx)
			if err := h.svc.Logout(ctx, refreshTokenFrom(route.Request(ctx))); err != nil {
				h.logger.WarnContext(ctx, "Logout token validation failed; proceeding to clear cookies", "error", err)
			}
			h.clearRefreshTokenCookie(w)
			ClearAssumedPrivilegesCookie(w, h.secureCookies)
			expireCookie(w, authOriginDomainCookie, false, http.SameSiteLaxMode, h.secureCookies)
			return &messageRes{Message: "Successfully logged out"}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, messageRes]{
		Method: http.MethodPost, Path: "/checkAuth",
		OperationID: "checkAuth", Hidden: true, RateLimit: route.WriteLimit, Auth: route.AuthNoOrg(auth.AuthModeJWT),
		Handler: func(context.Context, *route.Empty) (*messageRes, error) {
			return &messageRes{Message: "Authenticated"}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, refreshRes]{
		Method: http.MethodPost, Path: "/token",
		OperationID: "refreshAuthToken", Hidden: true, RateLimit: route.WriteLimit,
		Handler: func(ctx context.Context, _ *route.Empty) (*refreshRes, error) {
			w := route.ResponseWriter(ctx)
			verified, err := h.svc.VerifyRefreshToken(ctx, refreshTokenFrom(route.Request(ctx)), false)
			if err != nil {
				h.clearRefreshTokenCookie(w)
				return nil, err
			}
			user, err := h.svc.AssertRefreshTokenAccess(ctx, &verified.Claims)
			if err != nil {
				h.clearRefreshTokenCookie(w)
				return nil, err
			}
			refreshed, err := h.svc.RefreshAccessToken(ctx, verified, user)
			if err != nil {
				return nil, err
			}
			if refreshed.RefreshToken != "" {
				SetRefreshTokenCookie(w, refreshed.RefreshToken, h.secureCookies)
			}
			return &refreshRes{
				Token: refreshed.Token, RefreshToken: refreshed.RefreshToken,
				OrganizationID: refreshed.OrganizationID, SubOrganizationID: refreshed.SubOrganizationID,
			}, nil
		},
	})
}

// RegisterSessions mounts a user's session list and revocation; the caller supplies the /api/v2/users prefix.
func (h *Handler) RegisterSessions(r *route.Router) {
	jwt := route.Auth(auth.AuthModeJWT)

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/me/sessions",
		OperationID: "listUserSessions", Hidden: true, RateLimit: route.ReadLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			sessions, total, err := h.svc.ListSessions(ctx, actor.ActorID.String(), store.Page{Offset: req.Offset, Limit: req.Limit})
			if err != nil {
				return nil, err
			}
			res := &listRes{Sessions: make([]Session, len(sessions)), TotalCount: total}
			for i, session := range sessions {
				res.Sessions[i] = toSession(session)
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[route.Empty, messageRes]{
		Method: http.MethodDelete, Path: "/me/sessions",
		OperationID: "revokeAllUserSessions", Hidden: true, RateLimit: route.WriteLimit, Auth: jwt,
		Handler: func(ctx context.Context, _ *route.Empty) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.svc.RevokeAllSessions(ctx, actor.ActorID.String()); err != nil {
				return nil, err
			}
			return &messageRes{Message: "Successfully revoked all sessions"}, nil
		},
	})

	route.Register(r, route.Route[revokeReq, messageRes]{
		Method: http.MethodDelete, Path: "/me/sessions/{sessionId}",
		OperationID: "revokeUserSession", Hidden: true, RateLimit: route.WriteLimit, Auth: jwt,
		Handler: func(ctx context.Context, req *revokeReq) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if _, err := h.svc.RevokeSession(ctx, models.Key{ID: strings.TrimSpace(req.SessionID), UserID: actor.ActorID.String()}); err != nil {
				return nil, err
			}
			return &messageRes{Message: "Successfully revoked session"}, nil
		},
	})
}
