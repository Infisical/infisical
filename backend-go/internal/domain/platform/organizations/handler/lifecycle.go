package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type LifecycleAudit interface {
	Record(context.Context, *auth.Identity, *audit.RecordInput)
}

type CreatedEvents interface {
	RecordOrganizationCreated(context.Context, *auth.Identity, uuid.UUID, string)
}

type createOrganizationReq struct {
	Body struct {
		Name string `json:"name"`
	}
}

type updateOrganizationReq struct {
	OrganizationID string `path:"organizationId"`
	Body           settingsBody
}

type settingsBody struct {
	typeIssues                            []errutil.Issue
	Name                                  *string         `json:"name,omitzero"`
	Slug                                  *string         `json:"slug,omitzero"`
	ScimEnabled                           *bool           `json:"scimEnabled,omitzero"`
	DefaultMembershipRole                 *string         `json:"defaultMembershipRoleSlug,omitzero"`
	EnforceMfa                            *bool           `json:"enforceMfa,omitzero"`
	AllowedMfaMethods                     []string        `json:"allowedMfaMethods,omitzero"`
	AllowSecretSharingOutsideOrganization *bool           `json:"allowSecretSharingOutsideOrganization,omitzero"`
	UserTokenExpiration                   *string         `json:"userTokenExpiration,omitzero"`
	SecretsProductEnabled                 *bool           `json:"secretsProductEnabled,omitzero"`
	PkiProductEnabled                     *bool           `json:"pkiProductEnabled,omitzero"`
	KmsProductEnabled                     *bool           `json:"kmsProductEnabled,omitzero"`
	ScannerProductEnabled                 *bool           `json:"scannerProductEnabled,omitzero"`
	ShareSecretsProductEnabled            *bool           `json:"shareSecretsProductEnabled,omitzero"`
	MaxSharedSecretLifetime               *int            `json:"maxSharedSecretLifetime,omitzero"`
	MaxSharedSecretViewLimit              json.RawMessage `json:"maxSharedSecretViewLimit,omitzero"`
	BlockDuplicateSecretSyncDestinations  *bool           `json:"blockDuplicateSecretSyncDestinations,omitzero"`
	AllowCrossProjectSecretSharing        *bool           `json:"allowCrossProjectSecretSharing,omitzero"`
	RequireGatewayPools                   *bool           `json:"requireGatewayPools,omitzero"`
	McpEnabled                            *bool           `json:"mcpEnabled,omitzero"`
	SecretShareBrandConfig                json.RawMessage `json:"secretShareBrandConfig,omitzero"`
}

func (b *settingsBody) UnmarshalJSON(data []byte) error {
	type fields settingsBody
	if err := json.Unmarshal(data, (*fields)(b)); err != nil {
		return err
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	if raw == nil {
		b.typeIssues = append(b.typeIssues, errutil.Issue{Code: "invalid_type", Message: "Expected object, received null", Path: []any{}})
		return nil
	}
	for _, f := range []struct{ name, kind string }{
		{"name", "string"},
		{"slug", "string"},
		{"scimEnabled", "boolean"},
		{"defaultMembershipRoleSlug", "string"},
		{"enforceMfa", "boolean"},
		{"allowedMfaMethods", "array"},
		{"allowSecretSharingOutsideOrganization", "boolean"},
		{"userTokenExpiration", "string"},
		{"secretsProductEnabled", "boolean"},
		{"pkiProductEnabled", "boolean"},
		{"kmsProductEnabled", "boolean"},
		{"scannerProductEnabled", "boolean"},
		{"shareSecretsProductEnabled", "boolean"},
		{"maxSharedSecretLifetime", "number"},
		{"blockDuplicateSecretSyncDestinations", "boolean"},
		{"allowCrossProjectSecretSharing", "boolean"},
		{"requireGatewayPools", "boolean"},
		{"mcpEnabled", "boolean"},
	} {
		if string(raw[f.name]) == "null" {
			b.typeIssues = append(b.typeIssues, errutil.Issue{Code: "invalid_type", Message: "Expected " + f.kind + ", received null", Path: []any{f.name}})
		}
	}
	return nil
}

func (b *settingsBody) patch() (*models.SettingsPatch, error) {
	if len(b.typeIssues) > 0 {
		return nil, &errutil.ValidationError{Issues: b.typeIssues}
	}
	patch := &models.SettingsPatch{
		Name:                                  b.Name,
		Slug:                                  b.Slug,
		ScimEnabled:                           b.ScimEnabled,
		DefaultMembershipRole:                 b.DefaultMembershipRole,
		EnforceMfa:                            b.EnforceMfa,
		AllowedMfaMethods:                     b.AllowedMfaMethods,
		AllowSecretSharingOutsideOrganization: b.AllowSecretSharingOutsideOrganization,
		UserTokenExpiration:                   b.UserTokenExpiration,
		SecretsProductEnabled:                 b.SecretsProductEnabled,
		PkiProductEnabled:                     b.PkiProductEnabled,
		KmsProductEnabled:                     b.KmsProductEnabled,
		ScannerProductEnabled:                 b.ScannerProductEnabled,
		ShareSecretsProductEnabled:            b.ShareSecretsProductEnabled,
		MaxSharedSecretLifetime:               b.MaxSharedSecretLifetime,
		BlockDuplicateSecretSyncDestinations:  b.BlockDuplicateSecretSyncDestinations,
		AllowCrossProjectSecretSharing:        b.AllowCrossProjectSecretSharing,
		RequireGatewayPools:                   b.RequireGatewayPools,
		McpEnabled:                            b.McpEnabled,
		SecretShareBrandConfig:                b.SecretShareBrandConfig,
	}
	if b.MaxSharedSecretViewLimit != nil {
		var limit *int
		if err := json.Unmarshal(b.MaxSharedSecretViewLimit, &limit); err != nil {
			return nil, errutil.Invalid("Expected number or null", "maxSharedSecretViewLimit")
		}
		patch.MaxSharedSecretViewLimit = &limit
	}
	return patch, nil
}

type updateOrganizationRes struct {
	Message      string       `json:"message"`
	Organization organization `json:"organization"`
}

type deleteOrganizationReq struct {
	OrganizationID string `path:"organizationId"`
	Authorization  string `header:"Authorization"`
	UserAgent      string `header:"User-Agent"`
}

type deleteOrganizationRes struct {
	Organization organization `json:"organization"`
	AccessToken  string       `json:"accessToken"`
}

func (h *Handler) registerUpdate(r *route.Router) {
	route.Register(r, route.Route[updateOrganizationReq, updateOrganizationRes]{
		Method: http.MethodPatch, Path: "/{organizationId}", OperationID: "updateOrganization",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: h.updateOrganization,
	})
}

func (h *Handler) RegisterLifecycle(r *route.Router, alias bool) {
	route.Register(r, route.Route[createOrganizationReq, organizationRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createOrganization",
		RateLimit: route.WriteLimit, Auth: route.AuthNoOrg(auth.AuthModeJWT, auth.AuthModeAPIKey),
		Hidden: alias, Handler: h.createOrganization,
	})
	route.Register(r, route.Route[deleteOrganizationReq, deleteOrganizationRes]{
		Method: http.MethodDelete, Path: "/{organizationId}", OperationID: "deleteOrganization",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey),
		Hidden: alias, Handler: h.deleteOrganization,
	})
}

func (h *Handler) createOrganization(ctx context.Context, req *createOrganizationReq) (*organizationRes, error) {
	actor, err := lifecycleUser(ctx)
	if err != nil {
		return nil, err
	}
	view, err := h.deps.Service.CreateOrganization(ctx, actor, req.Body.Name)
	if err != nil {
		return nil, err
	}
	h.deps.CreatedEvents.RecordOrganizationCreated(ctx, actor, view.ID, view.Name)
	return &organizationRes{Organization: toOrganization(*view)}, nil
}

func (h *Handler) updateOrganization(ctx context.Context, req *updateOrganizationReq) (*updateOrganizationRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	patch, err := req.Body.patch()
	if err != nil {
		return nil, err
	}
	if err := patch.Validate(); err != nil {
		return nil, err
	}
	id, err := lifecycleOrgID(req.OrganizationID, actor)
	if err != nil {
		return nil, err
	}
	view, err := h.deps.Service.UpdateSettings(ctx, actor, id, patch)
	if err != nil {
		return nil, err
	}
	req.Body.Name, req.Body.Slug = patch.Name, patch.Slug
	req.Body.DefaultMembershipRole, req.Body.SecretShareBrandConfig = patch.DefaultMembershipRole, patch.SecretShareBrandConfig
	h.deps.Audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
		Type: audit.EventTypeUpdateOrg, Metadata: req.Body,
	}})
	return &updateOrganizationRes{Message: "Successfully updated organization", Organization: toOrganization(*view)}, nil
}

func (h *Handler) deleteOrganization(ctx context.Context, req *deleteOrganizationReq) (*deleteOrganizationRes, error) {
	actor, err := lifecycleUser(ctx)
	if err != nil {
		return nil, err
	}
	id, err := lifecycleOrgID(req.OrganizationID, actor)
	if err != nil {
		return nil, err
	}
	view, session, err := h.deps.Service.DeleteOrganization(ctx, actor, id, req.Authorization, req.UserAgent)
	if err != nil {
		return nil, err
	}
	if view.RootOrgID != nil {
		rootActor := *actor
		rootActor.OrgID = *view.RootOrgID
		h.deps.Audit.Record(ctx, &rootActor, &audit.RecordInput{Event: audit.Event{
			Type:     audit.EventTypeDeleteSubOrganization,
			Metadata: map[string]any{"name": view.Name, "slug": view.Slug, "organizationId": view.ID},
		}})
	}
	h.setSessionCookies(ctx, session.RefreshToken)
	return &deleteOrganizationRes{Organization: toOrganization(*view), AccessToken: session.AccessToken}, nil
}

func (h *Handler) setSessionCookies(ctx context.Context, refreshToken string) {
	w := route.ResponseWriter(ctx)
	http.SetCookie(w, &http.Cookie{
		Name: "jid", Value: refreshToken, Path: "/api", HttpOnly: true,
		SameSite: http.SameSiteStrictMode, Secure: h.deps.SecureCookies,
	})
	if !h.deps.IsCloud {
		return
	}
	site, err := url.Parse(h.deps.SiteURL)
	if err != nil || site.Hostname() == "" {
		return
	}
	parts := strings.Split(site.Hostname(), ".")
	domain := strings.Join(parts[max(len(parts)-2, 0):], ".")
	http.SetCookie(w, &http.Cookie{
		Name: "aod", Value: url.QueryEscape(h.deps.SiteURL), Path: "/", Domain: domain,
		SameSite: http.SameSiteStrictMode, Secure: h.deps.SecureCookies,
	})
}

func lifecycleUser(ctx context.Context) (*auth.Identity, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if actor.Actor != auth.ActorTypeUser {
		return nil, errutil.Forbidden("Insufficient privileges")
	}
	return actor, nil
}

func lifecycleOrgID(s string, actor *auth.Identity) (uuid.UUID, error) {
	id, err := uuid.Parse(strings.TrimSpace(s))
	if err != nil {
		return uuid.Nil, errutil.Forbidden("Your token is scoped to organization with ID %s, but this resource belongs to a different organization.", actor.OrgID)
	}
	return id, nil
}
