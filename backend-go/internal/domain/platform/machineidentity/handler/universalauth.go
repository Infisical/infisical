package handler

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// UniversalAuthHandler serves the Universal Auth routes.
type UniversalAuthHandler struct {
	universalAuth *service.UniversalAuth
	loginAudit    *LoginAudit
}

func NewUniversalAuthHandler(universalAuth *service.UniversalAuth, loginAudit *LoginAudit) *UniversalAuthHandler {
	return &UniversalAuthHandler{universalAuth: universalAuth, loginAudit: loginAudit}
}

type universalAuthLoginReq struct {
	Body struct {
		ClientID         *string `json:"clientId" validate:"required" doc:"Your Machine Identity Client ID."`
		ClientSecret     *string `json:"clientSecret" validate:"required" doc:"Your Machine Identity Client Secret."`
		OrganizationSlug *string `json:"organizationSlug,omitempty" doc:"When set, this will scope the login session to the specified sub-organization the machine identity has access to. If left empty, the session defaults to the organization where the machine identity was created in."`
	}
}

// Register mounts the routes; the caller supplies the /api/v1/auth prefix.
func (h *UniversalAuthHandler) Register(r *route.Router) {
	tags := []string{"Universal Auth"}

	route.Register(r, route.Route[universalAuthLoginReq, AccessTokenRes]{
		Method: http.MethodPost, Path: "/universal-auth/login",
		OperationID: "loginWithUniversalAuth", Tags: tags, Description: "Login with Universal Auth for machine identity",
		RateLimit: route.WriteLimit,
		Handler: func(ctx context.Context, req *universalAuthLoginReq) (*AccessTokenRes, error) {
			clientID := strings.TrimSpace(*req.Body.ClientID)
			organizationSlug, err := optionalSlug(req.Body.OrganizationSlug, "organizationSlug")
			if err != nil {
				return nil, err
			}
			login, err := h.universalAuth.Login(ctx, service.UniversalAuthLoginInput{
				ClientID: clientID, ClientSecret: strings.TrimSpace(*req.Body.ClientSecret),
				OrganizationSlug: organizationSlug, IPAddress: reqctx.ClientIP(ctx),
			})
			if err != nil {
				h.loginAudit.Refused(ctx, err, func(refused RefusedLogin) auditlog.Event {
					return auditlog.Event{Type: auditlog.EventTypeLoginIdentityUniversalAuthFailed, Metadata: auditlog.LoginIdentityUniversalAuthFailedEventMetadata{
						ClientID: clientID, IdentityID: &refused.IdentityID, ReasonCode: refused.ReasonCode, Message: refused.Message,
					}}
				})
				return nil, err
			}
			h.loginAudit.Succeeded(ctx, login.Identity, auditlog.Event{Type: auditlog.EventTypeLoginIdentityUniversalAuth, Metadata: auditlog.LoginIdentityUniversalAuthEventMetadata{
				IdentityID: login.UniversalAuth.IdentityID(), IdentityUniversalAuthID: login.UniversalAuth.ID(),
				ClientSecretID: login.ClientSecret.ID(), IdentityAccessTokenID: login.Issued.Token.ID(),
			}})
			return &AccessTokenRes{
				AccessToken: login.Issued.AccessToken, ExpiresIn: login.Issued.Token.TTL(),
				AccessTokenMaxTTL: login.Issued.Token.MaxTTL(), TokenType: "Bearer",
			}, nil
		},
	})
}

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

// optionalSlug applies the TS slugSchema() to a field that may be absent.
func optionalSlug(value *string, field string) (string, error) {
	if value == nil {
		return "", nil
	}
	slug := strings.TrimSpace(*value)
	switch {
	case slug == "":
		return "", errutil.Invalid("Slug field must be at least 1 lowercase character", field)
	case utf8.RuneCountInString(slug) > 64:
		return "", errutil.Invalid("Slug field must be at most 64 lowercase characters", field)
	case !slugPattern.MatchString(slug):
		return "", errutil.Invalid("Slug field can only contain lowercase letters, numbers, and hyphens", field)
	}
	return slug, nil
}

func errutilOf(err error) (*errutil.Error, bool) {
	var apiErr *errutil.Error
	ok := errors.As(err, &apiErr)
	return apiErr, ok
}
