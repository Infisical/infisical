// Package handler declares the /api/v1/pam/accounts routes.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/account/service"
	"github.com/infisical/api/internal/domain/pam/accounttype"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Auditor records audit events.
type Auditor interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit Auditor
}

func New(svc *service.Service, auditor Auditor) *Handler { return &Handler{svc: svc, audit: auditor} }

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

// notPorted is the answer of a route whose behavior is not in this version yet.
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

	route.Register(r, route.Route[idReq, permissionsRes]{
		Method: http.MethodGet, Path: "/{accountId}/permissions", OperationID: "getPamAccountPermissions", Tags: tags,
		Description: "Get the caller's effective resource permissions on this account, merging folder-level and direct account-level roles.",
		RateLimit:   route.ReadLimit, Auth: auth3,
		Handler: h.permissions,
	})

	route.Register(r, route.Route[idReq, sshCARes]{
		Method: http.MethodPost, Path: "/{accountId}/ssh-ca", OperationID: "getOrCreatePamSshCa", Tags: tags,
		Description: "Get or create an SSH certificate authority for an SSH PAM account", RateLimit: route.WriteLimit, Auth: auth3,
		Handler: h.sshCA,
	})
	route.Register(r, route.Route[idReq, sshCARes]{
		Method: http.MethodGet, Path: "/{accountId}/ssh-ca-public-key", OperationID: "getPamSshCaPublicKey", Tags: tags,
		Description: "Get the SSH CA public key for an SSH PAM account", RateLimit: route.ReadLimit, Auth: auth3,
		Handler: h.sshCA,
	})
	route.Register(r, route.Route[idReq, sshCASetupScript]{
		Method: http.MethodGet, Path: "/{accountId}/ssh-ca-setup", OperationID: "getPamSshCaSetupScript", Tags: tags,
		Description: "Get the SSH CA setup script for an SSH PAM account", RateLimit: route.ReadLimit, Auth: auth3,
		Handler: h.sshCASetup,
	})

	route.Register(r, route.Route[idReq, heartbeatRes]{
		Method: http.MethodGet, Path: "/{accountId}/health", OperationID: "getPamAccountCredentialHealth", Tags: tags,
		Description: "Get a PAM account's credential health", RateLimit: route.ReadLimit, Auth: auth2,
		Handler: h.getHeartbeat,
	})

	route.Register(r, route.Route[route.Empty, typesRes]{
		Method: http.MethodGet, Path: "/types", OperationID: "listPamAccountTypes", Tags: tags,
		Description: "List supported PAM account types and their form field metadata", RateLimit: route.ReadLimit, Auth: auth3,
		Handler: func(context.Context, *route.Empty) (*typesRes, error) {
			return &typesRes{AccountTypes: models.TypeMetadata()}, nil
		},
	})

	for _, t := range accounttype.All {
		typ := t
		route.Register(r, route.Route[idReq, deleteRes]{
			Method: http.MethodDelete, Path: "/" + string(typ) + "/{accountId}", OperationID: "delete" + pascal(string(typ)) + "PamAccount",
			Tags: tags, Description: "Delete a " + string(typ) + " PAM account", RateLimit: route.WriteLimit, Auth: auth3,
			Handler: func(ctx context.Context, req *idReq) (*deleteRes, error) { return h.delete(ctx, typ, req) },
		})
	}

	unported := []struct {
		method, path, operationID, description string
		limit                                  route.RateLimit
		auth                                   route.AuthSpec
	}{
		{http.MethodGet, "/", "listPamAccounts", "List all PAM accounts in the project", route.ReadLimit, auth3},
		{http.MethodGet, "/accessible", "listAccessiblePamAccounts", "List PAM accounts the caller can launch", route.ReadLimit, auth3},
		{http.MethodGet, "/{accountId}/rotation", "getPamAccountRotation", "Get a PAM account's credential rotation state", route.ReadLimit, auth3},
		{http.MethodGet, "/{accountId}/dependencies", "listPamAccountDependencies", "List accounts that use this account for rotation", route.ReadLimit, auth3},
		{http.MethodPatch, "/{accountId}/rotation", "setPamAccountRotationAccount", "Set the account used to rotate this account's credentials", route.WriteLimit, auth3},
		{http.MethodPost, "/{accountId}/health/check", "checkPamAccountCredentialHealth", "Check a PAM account's credentials now", route.WriteLimit, auth2},
		{http.MethodPost, "/{accountId}/rotation/rotate", "rotatePamAccountCredentials", "Rotate a PAM account's credentials now", route.WriteLimit, auth3},
		{http.MethodGet, "/{accountId}/rotation/rotation-account-candidates", "listPamRotationAccountCandidates", "List accounts that can rotate this account", route.ReadLimit, auth3},
		{http.MethodPost, "/{accountId}/credentials", "getPamAccountCredentials", "Reveal a PAM account's credentials", route.WriteLimit, auth2},
	}
	notPortedRoute := func(method, path, operationID, description string, limit route.RateLimit, authSpec route.AuthSpec) {
		route.Register(r, route.Route[route.Empty, notPorted]{
			Method: method, Path: path, OperationID: operationID, Tags: tags, Description: description,
			RateLimit: limit, Auth: authSpec,
			Handler: func(context.Context, *route.Empty) (*notPorted, error) {
				return nil, errutil.NotImplemented("This PAM account operation is not supported in this version")
			},
		})
	}
	for _, u := range unported {
		notPortedRoute(u.method, u.path, u.operationID, u.description, u.limit, u.auth)
	}
	for _, t := range accounttype.All {
		typ, name := string(t), pascal(string(t))
		notPortedRoute(http.MethodPost, "/"+typ, "create"+name+"PamAccount", "Create a new "+typ+" PAM account", route.WriteLimit, auth3)
		notPortedRoute(http.MethodPatch, "/"+typ+"/{accountId}", "update"+name+"PamAccount", "Update a "+typ+" PAM account", route.WriteLimit, auth3)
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

type membershipRole struct {
	Role           string  `json:"role"`
	CustomRoleSlug *string `json:"customRoleSlug"`
}

type membership struct {
	ID              uuid.UUID        `json:"id"`
	ActorUserID     *uuid.UUID       `json:"actorUserId"`
	ActorIdentityID *uuid.UUID       `json:"actorIdentityId"`
	ActorGroupID    *uuid.UUID       `json:"actorGroupId"`
	Roles           []membershipRole `json:"roles"`
}

type permissionsRes struct {
	Data struct {
		Permissions [][]string   `json:"permissions"`
		Memberships []membership `json:"memberships"`
	} `json:"data"`
}

func (h *Handler) permissions(ctx context.Context, req *idReq) (*permissionsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	p, err := h.svc.Permissions(ctx, actor, req.AccountID)
	if err != nil {
		return nil, err
	}
	res := &permissionsRes{}
	res.Data.Permissions = p.Rules
	res.Data.Memberships = make([]membership, len(p.Memberships))
	for i := range p.Memberships {
		m := &p.Memberships[i]
		roles := make([]membershipRole, len(m.Roles))
		for j, r := range m.Roles {
			roles[j] = membershipRole{Role: r.Role, CustomRoleSlug: r.CustomRoleSlug}
		}
		res.Data.Memberships[i] = membership{ID: m.ID, ActorUserID: m.ActorUserID, ActorIdentityID: m.ActorIdentityID,
			ActorGroupID: m.ActorGroupID, Roles: roles}
	}
	return res, nil
}

func pascal(s string) string {
	parts := strings.Split(s, "-")
	for i, p := range parts {
		if p != "" {
			parts[i] = strings.ToUpper(p[:1]) + p[1:]
		}
	}
	return strings.Join(parts, "")
}

type baseAccount struct {
	ID                    uuid.UUID       `json:"id"`
	Name                  string          `json:"name"`
	Description           *string         `json:"description"`
	FolderID              *uuid.UUID      `json:"folderId"`
	TemplateID            uuid.UUID       `json:"templateId"`
	GatewayID             *uuid.UUID      `json:"gatewayId"`
	GatewayPoolID         *uuid.UUID      `json:"gatewayPoolId"`
	RecordingConnectionID *uuid.UUID      `json:"recordingConnectionId"`
	SettingsOverrides     json.RawMessage `json:"settingsOverrides"`
	CreatedAt             time.Time       `json:"createdAt"`
	UpdatedAt             time.Time       `json:"updatedAt"`
}

func toBase(a *models.Account) baseAccount {
	r := a.Record()
	return baseAccount{ID: r.ID, Name: r.Name, Description: r.Description, FolderID: r.FolderID, TemplateID: r.TemplateID,
		GatewayID: r.GatewayID, GatewayPoolID: r.GatewayPoolID, RecordingConnectionID: r.RecordingConnectionID,
		SettingsOverrides: nullJSON(r.SettingsOverrides), CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
}

type deleteRes struct {
	Account baseAccount `json:"account"`
}

// delete is the per-type DELETE route. Like the TS route, the path's type only names the audit event; the
// account is deleted whatever its type.
func (h *Handler) delete(ctx context.Context, typ accounttype.Type, req *idReq) (*deleteRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	d, err := h.svc.Delete(ctx, actor, req.AccountID)
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: d.Account.ProjectID(), Event: audit.Event{
		Type: audit.EventTypePamAccountDelete,
		Metadata: audit.PamAccountDeleteEventMetadata{AccountID: d.Account.ID().String(), AccountType: string(typ),
			AccountName: d.Account.Name()},
	}})
	return &deleteRes{Account: toBase(d.Account)}, nil
}

type typesRes struct {
	AccountTypes []json.RawMessage `json:"accountTypes"`
}

// RegisterDeviceVerification declares the /api/v1/pam/device-verifications routes, which are not in this version.
func RegisterDeviceVerification(r *route.Router) {
	authJWT := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	for _, u := range []struct {
		method, path, operationID string
		limit                     route.RateLimit
	}{
		{http.MethodPost, "/", "createPamDeviceVerification", route.WriteLimit},
		{http.MethodPost, "/check", "checkPamDevice", route.WriteLimit},
		{http.MethodPost, "/complete", "completePamDeviceVerification", route.WriteLimit},
		{http.MethodGet, "/{verificationId}", "getPamDeviceVerification", route.ReadLimit},
	} {
		route.Register(r, route.Route[route.Empty, notPorted]{
			Method: u.method, Path: u.path, OperationID: u.operationID, RateLimit: u.limit, Auth: authJWT,
			Handler: func(context.Context, *route.Empty) (*notPorted, error) {
				return nil, errutil.NotImplemented("PAM device verification is not supported in this version")
			},
		})
	}
}
