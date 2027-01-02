// Package handler declares the /api/v1/pam/accounts routes.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/account/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

type accountDetail struct {
	ID                         uuid.UUID                   `json:"id"`
	Name                       string                      `json:"name"`
	Description                *string                     `json:"description"`
	FolderID                   *uuid.UUID                  `json:"folderId"`
	FolderName                 *string                     `json:"folderName"`
	TemplateID                 uuid.UUID                   `json:"templateId"`
	TemplateName               string                      `json:"templateName"`
	TemplatePolicies           json.RawMessage             `json:"templatePolicies"`
	TemplateSettings           json.RawMessage             `json:"templateSettings"`
	AccountType                string                      `json:"accountType"`
	GatewayID                  *uuid.UUID                  `json:"gatewayId"`
	GatewayPoolID              *uuid.UUID                  `json:"gatewayPoolId"`
	RecordingConnectionID      *uuid.UUID                  `json:"recordingConnectionId"`
	SettingsOverrides          json.RawMessage             `json:"settingsOverrides"`
	ConnectionDetails          map[string]any              `json:"connectionDetails"`
	Credentials                map[string]any              `json:"credentials"`
	WebAccessUnavailableReason *string                     `json:"webAccessUnavailableReason"`
	IsAccessible               bool                        `json:"isAccessible"`
	AccessibilityIssues        []models.AccessibilityIssue `json:"accessibilityIssues"`
	IsStale                    bool                        `json:"isStale"`
	CreatedAt                  time.Time                   `json:"createdAt"`
	UpdatedAt                  time.Time                   `json:"updatedAt"`
}

func nullJSON(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return json.RawMessage("null")
	}
	return raw
}

func toDetail(v *service.View) accountDetail {
	r, t := v.Detail.Account.Record(), v.Detail.Template
	return accountDetail{
		ID: r.ID, Name: r.Name, Description: r.Description, FolderID: r.FolderID, FolderName: v.Detail.FolderName,
		TemplateID: r.TemplateID, TemplateName: t.Name, TemplatePolicies: nullJSON(t.Policies),
		TemplateSettings: nullJSON(t.Settings), AccountType: string(t.Type), GatewayID: r.GatewayID,
		GatewayPoolID: r.GatewayPoolID, RecordingConnectionID: r.RecordingConnectionID,
		SettingsOverrides: nullJSON(r.SettingsOverrides), ConnectionDetails: v.ConnectionDetails,
		Credentials: v.Credentials, WebAccessUnavailableReason: v.WebAccessUnavailableReason,
		IsAccessible: len(v.AccessibilityIssues) == 0, AccessibilityIssues: v.AccessibilityIssues,
		IsStale: v.Detail.IsStale, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
}

type idReq struct {
	AccountID uuid.UUID `path:"accountId" doc:"The ID of the account"`
}

type getRes struct {
	Account accountDetail `json:"account"`
}

// notPorted is the answer of a route whose behaviour is not in this version yet.
type notPorted struct{}

func (h *Handler) Register(r *route.Router) {
	auth3 := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	auth2 := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"PAM Accounts"}

	route.Register(r, route.Route[idReq, getRes]{
		Method: http.MethodGet, Path: "/{accountId}", OperationID: "getPamAccount", Tags: tags,
		Description: "Get a PAM account by ID", RateLimit: route.ReadLimit, Auth: auth3,
		Handler: h.get,
	})

	unported := []struct {
		method, path, operationID, description string
		limit                                  route.RateLimit
		auth                                   route.AuthSpec
	}{
		{http.MethodGet, "/types", "listPamAccountTypes", "List supported PAM account types and their form field metadata", route.ReadLimit, auth3},
		{http.MethodGet, "/", "listPamAccounts", "List all PAM accounts in the project", route.ReadLimit, auth3},
		{http.MethodGet, "/accessible", "listAccessiblePamAccounts", "List PAM accounts the caller can launch", route.ReadLimit, auth3},
		{http.MethodGet, "/{accountId}/permissions", "getPamAccountPermissions", "Get the caller's permissions on a PAM account", route.ReadLimit, auth3},
		{http.MethodGet, "/{accountId}/rotation", "getPamAccountRotation", "Get a PAM account's credential rotation state", route.ReadLimit, auth3},
		{http.MethodGet, "/{accountId}/dependencies", "listPamAccountDependencies", "List accounts that use this account for rotation", route.ReadLimit, auth3},
		{http.MethodPatch, "/{accountId}/rotation", "setPamAccountRotationAccount", "Set the account used to rotate this account's credentials", route.WriteLimit, auth3},
		{http.MethodGet, "/{accountId}/health", "getPamAccountCredentialHealth", "Get a PAM account's credential health", route.ReadLimit, auth2},
		{http.MethodPost, "/{accountId}/health/check", "checkPamAccountCredentialHealth", "Check a PAM account's credentials now", route.WriteLimit, auth2},
		{http.MethodPost, "/{accountId}/rotation/rotate", "rotatePamAccountCredentials", "Rotate a PAM account's credentials now", route.WriteLimit, auth3},
		{http.MethodGet, "/{accountId}/rotation/rotation-account-candidates", "listPamRotationAccountCandidates", "List accounts that can rotate this account", route.ReadLimit, auth3},
		{http.MethodPost, "/{accountId}/credentials", "getPamAccountCredentials", "Reveal a PAM account's credentials", route.WriteLimit, auth2},
		{http.MethodPost, "/{accountId}/ssh-ca", "getOrCreatePamSshCa", "Get or create the SSH CA of a PAM account", route.WriteLimit, auth3},
		{http.MethodGet, "/{accountId}/ssh-ca-public-key", "getPamSshCaPublicKey", "Get the SSH CA public key of a PAM account", route.ReadLimit, auth3},
		{http.MethodGet, "/{accountId}/ssh-ca-setup", "getPamSshCaSetupScript", "Get the SSH CA setup script of a PAM account", route.ReadLimit, auth3},
	}
	for _, u := range unported {
		route.Register(r, route.Route[route.Empty, notPorted]{
			Method: u.method, Path: u.path, OperationID: u.operationID, Tags: tags, Description: u.description,
			RateLimit: u.limit, Auth: u.auth,
			Handler: func(context.Context, *route.Empty) (*notPorted, error) {
				return nil, errutil.NotImplemented("This PAM account operation is not supported in this version")
			},
		})
	}
}

func (h *Handler) get(ctx context.Context, req *idReq) (*getRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	v, err := h.svc.Get(ctx, actor, req.AccountID)
	if err != nil {
		return nil, err
	}
	return &getRes{Account: toDetail(v)}, nil
}
