// Package handler exposes password sign-in over HTTP.
// Spec: backend/src/domains/platform/user-accounts/ce/router/sign-in-router.ts.
package handler

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/signin/service"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	sessionhandler "github.com/infisical/api/internal/domain/platform/usersession/handler"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// The key material the TS backend has issued since SRP v2; older versions no longer exist.
const encryptionVersion = 2

// Cookies says how the session cookies are written.
type Cookies struct {
	// Secure is HTTPS_ENABLED: the cookies are sent over HTTPS only.
	Secure bool
	// IsCloud and SiteURL decide the auth origin domain cookie, which only a cloud deployment sets.
	IsCloud bool
	SiteURL string
}

type Handler struct {
	svc     *service.Service
	cookies Cookies
}

func New(svc *service.Service, cookies Cookies) *Handler {
	return &Handler{svc: svc, cookies: cookies}
}

// setSignedInCookies hands the browser its new session and drops what a previous one left behind.
func (h *Handler) setSignedInCookies(w http.ResponseWriter, refreshToken string) {
	sessionhandler.SetRefreshTokenCookie(w, refreshToken, h.cookies.Secure)
	if h.cookies.IsCloud {
		sessionhandler.SetAuthOriginDomainCookie(w, h.cookies.SiteURL, h.cookies.Secure)
	}
	sessionhandler.ClearAssumedPrivilegesCookie(w, h.cookies.Secure)
}

type (
	login1Req struct {
		Body struct {
			Email             *string `json:"email" validate:"required"`
			ProviderAuthToken *string `json:"providerAuthToken"`
			ClientPublicKey   *string `json:"clientPublicKey" validate:"required"`
		}
	}
	login1Res struct {
		ServerPublicKey string  `json:"serverPublicKey"`
		Salt            *string `json:"salt"`
	}

	login2Req struct {
		Body struct {
			Email             *string `json:"email" validate:"required"`
			ProviderAuthToken *string `json:"providerAuthToken"`
			ClientProof       *string `json:"clientProof" validate:"required"`
			CaptchaToken      *string `json:"captchaToken"`
			Password          *string `json:"password" validate:"required"`
		}
	}
	login2Res struct {
		EncryptionVersion int    `json:"encryptionVersion"`
		Token             string `json:"token"`
	}

	loginReq struct {
		Body struct {
			Email        *string `json:"email" validate:"required"`
			Password     *string `json:"password" validate:"required"`
			CaptchaToken *string `json:"captchaToken"`
		}
	}
	loginRes struct {
		AccessToken string `json:"accessToken"`
	}

	selectOrganizationReq struct {
		Body struct {
			OrganizationID *string `json:"organizationId" validate:"required"`
			UserAgent      *string `json:"userAgent" validate:"omitempty,oneof=cli" enum:"cli"`
		}
	}
	selectOrganizationRes struct {
		Token        string `json:"token"`
		IsMfaEnabled bool   `json:"isMfaEnabled"`
		MfaMethod    string `json:"mfaMethod,omitempty"`
	}
)

const githubProviderAccessTokenCookie = "x-infisical-github-auth-access-token"

// idpMfaOrgIDOf reads the organization whose identity provider vouched for MFA out of the session
// token. The authenticator has verified the token already and does not carry this claim on the
// identity, so the payload is only decoded here.
func idpMfaOrgIDOf(r *http.Request) string {
	token, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	segments := strings.Split(token, ".")
	if len(segments) != 3 {
		return ""
	}
	payload, err := base64.RawURLEncoding.DecodeString(segments[1])
	if err != nil {
		return ""
	}
	var claims struct {
		IdpMfaOrgID string `json:"idpMfaOrgId"`
	}
	if err := json.Unmarshal(payload, &claims); err != nil {
		return ""
	}
	return claims.IdpMfaOrgID
}

func idOrEmpty(id uuid.UUID) string {
	if id == uuid.Nil {
		return ""
	}
	return id.String()
}

func (h *Handler) selectOrganization(ctx context.Context, req *selectOrganizationReq) (*selectOrganizationRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	r, w := route.Request(ctx), route.ResponseWriter(ctx)
	userAgent := trimmed(req.Body.UserAgent)
	if userAgent == "" {
		userAgent = r.Header.Get("User-Agent")
	}
	selection, err := h.svc.SelectOrganization(ctx, service.SelectOrganizationInput{
		UserAgent:        userAgent,
		IP:               reqctx.ClientIP(ctx),
		OrganizationID:   trimmed(req.Body.OrganizationID),
		UserID:           actor.ActorID.String(),
		AuthMethod:       usermodels.AuthMethod(actor.AuthMethod),
		ActorRootOrgID:   idOrEmpty(actor.RootOrgID),
		IssuingRootOrgID: idOrEmpty(actor.SessionRootOrgID),
		IsMfaVerified:    actor.IsMfaVerified,
		MfaMethod:        actor.MfaMethod,
		IdpMfaOrgID:      idpMfaOrgIDOf(r),
	})
	if err != nil {
		return nil, err
	}
	if selection.Mfa != "" {
		return &selectOrganizationRes{Token: selection.Mfa, IsMfaEnabled: true, MfaMethod: string(selection.MfaMethod)}, nil
	}
	// TODO(port): user-federation syncs the user's GitHub organization teams from this cookie's
	// token before it is cleared.
	if _, err := r.Cookie(githubProviderAccessTokenCookie); err == nil {
		http.SetCookie(w, &http.Cookie{
			Name: githubProviderAccessTokenCookie, Value: "", Path: "/api", HttpOnly: true,
			SameSite: http.SameSiteStrictMode, Secure: h.cookies.Secure, MaxAge: -1,
		})
	}
	h.setSignedInCookies(w, selection.Refresh)
	return &selectOrganizationRes{Token: selection.Access, IsMfaEnabled: false}, nil
}

func trimmed(value *string) string {
	if value == nil {
		return ""
	}
	return strings.TrimSpace(*value)
}

func (h *Handler) login(ctx context.Context, email, password, captchaToken string) (*service.LoginResult, error) {
	userAgent := route.Request(ctx).Header.Get("User-Agent")
	if userAgent == "" {
		return nil, errutil.BadRequest("User agent header is required")
	}
	result, err := h.svc.Login(ctx, service.LoginInput{
		Email: email, Password: password, IP: reqctx.ClientIP(ctx), UserAgent: userAgent, CaptchaToken: captchaToken,
	})
	if err != nil {
		return nil, err
	}
	h.setSignedInCookies(route.ResponseWriter(ctx), result.Refresh)
	return result, nil
}

// Register mounts password sign-in; the caller supplies the /api/v3/auth prefix.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[login1Req, login1Res]{
		Method: http.MethodPost, Path: "/login1",
		OperationID: "loginGenServerPublicKeyV3", Hidden: true, RateLimit: route.AuthLimit,
		Handler: func(ctx context.Context, req *login1Req) (*login1Res, error) {
			key, err := h.svc.GenerateServerPublicKey(ctx, service.ServerPublicKeyInput{
				Email: trimmed(req.Body.Email), ClientPublicKey: trimmed(req.Body.ClientPublicKey),
				ProviderAuthToken: trimmed(req.Body.ProviderAuthToken),
			})
			if err != nil {
				return nil, err
			}
			return &login1Res{ServerPublicKey: key.ServerPublicKey, Salt: key.Salt}, nil
		},
	})

	route.Register(r, route.Route[login2Req, login2Res]{
		Method: http.MethodPost, Path: "/login2",
		OperationID: "loginExchangeClientProofV3", Hidden: true, RateLimit: route.AuthLimit,
		Handler: func(ctx context.Context, req *login2Req) (*login2Res, error) {
			result, err := h.login(ctx, trimmed(req.Body.Email), trimmed(req.Body.Password), trimmed(req.Body.CaptchaToken))
			if err != nil {
				return nil, err
			}
			return &login2Res{Token: result.Access, EncryptionVersion: encryptionVersion}, nil
		},
	})

	// Password sign-in without SRP.
	route.Register(r, route.Route[loginReq, loginRes]{
		Method: http.MethodPost, Path: "/login",
		OperationID: "loginV3", Hidden: true, RateLimit: route.AuthLimit,
		Handler: func(ctx context.Context, req *loginReq) (*loginRes, error) {
			result, err := h.login(ctx, trimmed(req.Body.Email), trimmed(req.Body.Password), trimmed(req.Body.CaptchaToken))
			if err != nil {
				return nil, err
			}
			return &loginRes{AccessToken: result.Access}, nil
		},
	})
	route.Register(r, route.Route[selectOrganizationReq, selectOrganizationRes]{
		Method: http.MethodPost, Path: "/select-organization",
		OperationID: "selectOrganizationV3", Hidden: true, RateLimit: route.AuthLimit,
		Auth: route.AuthSpec{
			Modes: []auth.AuthMode{auth.AuthModeJWT}, AllowNoOrg: true, SkipOrgSsoCheck: true, SkipOrgBlocklistCheck: true,
		},
		Handler: h.selectOrganization,
	})
}
