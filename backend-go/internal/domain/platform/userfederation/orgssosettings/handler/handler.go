// Package handler exposes an organization's SSO settings over HTTP.
// Spec: backend/src/domains/platform/user-federation/ce/router/org-sso-settings-router.ts.
package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/service"
	"github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AuditLog records what a request did.
type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
}

func New(svc *service.Service, auditLog AuditLog) *Handler {
	return &Handler{svc: svc, audit: auditLog}
}

type ssoSettings struct {
	OrgID                 uuid.UUID `json:"orgId"`
	AuthEnforced          bool      `json:"authEnforced"`
	GoogleSsoAuthEnforced bool      `json:"googleSsoAuthEnforced"`
	BypassOrgAuthEnabled  bool      `json:"bypassOrgAuthEnabled"`
	SsoMfaTrust           string    `json:"ssoMfaTrust"`
	TrustSsoEmails        bool      `json:"trustSsoEmails"`
}

type (
	getReq      struct{}
	settingsRes struct {
		SsoSettings ssoSettings `json:"ssoSettings"`
	}
	updateReq struct {
		Body struct {
			AuthEnforced          *bool   `json:"authEnforced" doc:"Whether members must sign in through the organization's SAML, OIDC or LDAP configuration."`
			GoogleSsoAuthEnforced *bool   `json:"googleSsoAuthEnforced" doc:"Whether members must sign in with Google."`
			BypassOrgAuthEnabled  *bool   `json:"bypassOrgAuthEnabled" doc:"Whether organization admins may bypass SSO enforcement."`
			SsoMfaTrust           *string `json:"ssoMfaTrust" validate:"omitempty,oneof=none signal always" doc:"Whether the identity provider's MFA counts as Infisical's."`
			TrustSsoEmails        *bool   `json:"trustSsoEmails" doc:"Whether a first SAML or OIDC sign-in takes the identity provider's email as verified."`
		}
	}
)

func toRes(view *service.View) *settingsRes {
	return &settingsRes{SsoSettings: ssoSettings{
		OrgID: view.OrgID, AuthEnforced: view.AuthEnforced, GoogleSsoAuthEnforced: view.GoogleSsoAuthEnforced,
		BypassOrgAuthEnabled: view.BypassOrgAuthEnabled, SsoMfaTrust: string(view.SsoMfaTrust), TrustSsoEmails: view.TrustSsoEmails,
	}}
}

// Register mounts the routes; the caller supplies the /api/v1/organization prefix.
func (h *Handler) Register(r *route.Router) {
	authModes := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"SSO Settings"}

	route.Register(r, route.Route[getReq, settingsRes]{
		Method: http.MethodGet, Path: "/sso-settings",
		OperationID: "getOrganizationSsoSettings", Tags: tags, RateLimit: route.ReadLimit, Auth: authModes,
		Description: "Get the organization's SSO enforcement settings",
		Handler: func(ctx context.Context, _ *getReq) (*settingsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.GetSettings(ctx, actor)
			if err != nil {
				return nil, err
			}
			return toRes(view), nil
		},
	})

	route.Register(r, route.Route[updateReq, settingsRes]{
		Method: http.MethodPatch, Path: "/sso-settings",
		OperationID: "updateOrganizationSsoSettings", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Description: "Update the organization's SSO enforcement settings.",
		Handler: func(ctx context.Context, req *updateReq) (*settingsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			body := &req.Body
			change := models.SignInChange{
				AuthEnforced: body.AuthEnforced, GoogleSsoAuthEnforced: body.GoogleSsoAuthEnforced,
				BypassOrgAuthEnabled: body.BypassOrgAuthEnabled, TrustSsoEmails: body.TrustSsoEmails,
			}
			// The audit event carries the body as sent: only the settings the caller named.
			sent := map[string]any{}
			if body.AuthEnforced != nil {
				sent["authEnforced"] = *body.AuthEnforced
			}
			if body.GoogleSsoAuthEnforced != nil {
				sent["googleSsoAuthEnforced"] = *body.GoogleSsoAuthEnforced
			}
			if body.BypassOrgAuthEnabled != nil {
				sent["bypassOrgAuthEnabled"] = *body.BypassOrgAuthEnabled
			}
			if body.SsoMfaTrust != nil {
				trust := models.MFATrust(*body.SsoMfaTrust)
				change.SsoMfaTrust = &trust
				sent["ssoMfaTrust"] = *body.SsoMfaTrust
			}
			if body.TrustSsoEmails != nil {
				sent["trustSsoEmails"] = *body.TrustSsoEmails
			}
			if len(sent) == 0 {
				return nil, errutil.Invalid("Provide at least one SSO setting to update")
			}

			view, err := h.svc.UpdateSignInSettings(ctx, actor, change)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				Event: auditlog.Event{Type: auditlog.EventTypeUpdateOrgSsoSettings, Metadata: sent},
			})
			return toRes(view), nil
		},
	})
}
