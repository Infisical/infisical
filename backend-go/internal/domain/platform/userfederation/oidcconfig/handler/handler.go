// Package handler exposes an org's OpenID Connect sign-in config over HTTP.
// Spec: backend/src/domains/platform/user-federation/ee/router/oidc-config-router.ts.
package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/logurl"
	"github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/service"
	"github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AuditLog records what a request did.
type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

// Telemetry records a product analytics event for the request's actor and org.
type Telemetry interface {
	Record(ctx context.Context, event string, properties map[string]any)
}

const eventSSOConfigured = "SSO Configured"

type Handler struct {
	svc       *service.Service
	audit     AuditLog
	telemetry Telemetry
}

func New(svc *service.Service, auditLog AuditLog, telemetry Telemetry) *Handler {
	return &Handler{svc: svc, audit: auditLog, telemetry: telemetry}
}

// sanitizedConfig is a stored config without its encrypted columns.
type sanitizedConfig struct {
	ID                     uuid.UUID `json:"id"`
	Issuer                 *string   `json:"issuer"`
	AuthorizationEndpoint  *string   `json:"authorizationEndpoint"`
	ConfigurationType      string    `json:"configurationType"`
	DiscoveryURL           *string   `json:"discoveryURL"`
	JwksURI                *string   `json:"jwksUri"`
	TokenEndpoint          *string   `json:"tokenEndpoint"`
	UserinfoEndpoint       *string   `json:"userinfoEndpoint"`
	OrgID                  uuid.UUID `json:"orgId"`
	IsActive               bool      `json:"isActive"`
	AllowedEmailDomains    *string   `json:"allowedEmailDomains"`
	ManageGroupMemberships bool      `json:"manageGroupMemberships"`
	JwtSignatureAlgorithm  string    `json:"jwtSignatureAlgorithm"`
	MfaClaimName           string    `json:"mfaClaimName"`
	MfaAmrValues           []string  `json:"mfaAmrValues"`
	GroupsClaimName        string    `json:"groupsClaimName"`
	AdditionalScopes       []string  `json:"additionalScopes"`
}

// configView adds the decrypted client credentials an admin sees.
type configView struct {
	sanitizedConfig
	ClientID     string `json:"clientId"`
	ClientSecret string `json:"clientSecret"`
}

func toSanitized(rec *models.Record) *sanitizedConfig {
	return &sanitizedConfig{
		ID: rec.ID, Issuer: rec.Issuer, AuthorizationEndpoint: rec.AuthorizationEndpoint,
		ConfigurationType: string(rec.ConfigurationType), DiscoveryURL: rec.DiscoveryURL, JwksURI: rec.JwksURI,
		TokenEndpoint: rec.TokenEndpoint, UserinfoEndpoint: rec.UserinfoEndpoint, OrgID: rec.OrgID, IsActive: rec.IsActive,
		AllowedEmailDomains: rec.AllowedEmailDomains, ManageGroupMemberships: rec.ManageGroupMemberships,
		JwtSignatureAlgorithm: rec.JwtSignatureAlgorithm, MfaClaimName: rec.MfaClaimName, MfaAmrValues: rec.MfaAmrValues,
		GroupsClaimName: rec.GroupsClaimName, AdditionalScopes: rec.AdditionalScopes,
	}
}

type (
	createReq struct {
		Body struct {
			AllowedEmailDomains    string    `json:"allowedEmailDomains" doc:"A list of allowed email domains that users can use to authenticate with. This field is comma separated. Example: 'example.com,acme.com'"`
			ConfigurationType      string    `json:"configurationType" validate:"required,oneof=custom discoveryURL" enum:"custom,discoveryURL" doc:"The configuration type to use for the OIDC configuration."`
			Issuer                 string    `json:"issuer" doc:"The issuer for the OIDC configuration. This is only supported when the OIDC configuration type is set to 'custom'."`
			DiscoveryURL           string    `json:"discoveryURL" doc:"The URL of the OIDC discovery endpoint."`
			AuthorizationEndpoint  string    `json:"authorizationEndpoint" doc:"The endpoint to use for OIDC authorization. This is only supported when the OIDC configuration type is set to 'custom'."`
			JwksURI                string    `json:"jwksUri" doc:"The URL of the OIDC JWKS endpoint."`
			TokenEndpoint          string    `json:"tokenEndpoint" doc:"The token endpoint to use for OIDC token exchange."`
			UserinfoEndpoint       string    `json:"userinfoEndpoint" doc:"The userinfo endpoint to get user information from the OIDC provider."`
			ClientID               *string   `json:"clientId" validate:"required" doc:"The client ID to use for OIDC authentication."`
			ClientSecret           *string   `json:"clientSecret" validate:"required" doc:"The client secret to use for OIDC authentication."`
			IsActive               *bool     `json:"isActive" validate:"required" doc:"Whether to enable or disable this OIDC configuration."`
			MfaClaimName           *string   `json:"mfaClaimName" doc:"The ID token claim that tells whether the user completed MFA at the identity provider."`
			MfaAmrValues           *[]string `json:"mfaAmrValues" doc:"Values of the MFA claim that count as MFA."`
			ManageGroupMemberships bool      `json:"manageGroupMemberships" doc:"Whether to manage group memberships for the OIDC configuration. If enabled, users will automatically be assigned groups when they sign in, based on which groups they are a member of in the OIDC provider."`
			GroupsClaimName        *string   `json:"groupsClaimName" doc:"The ID token claim group sync reads the user's groups from."`
			AdditionalScopes       *[]string `json:"additionalScopes" doc:"Scopes to request beyond profile, email and openid."`
			JwtSignatureAlgorithm  string    `json:"jwtSignatureAlgorithm" validate:"omitempty,oneof=RS256 HS256 RS512 EdDSA" enum:"RS256,HS256,RS512,EdDSA" doc:"The algorithm to use for JWT signature verification."`
		}
	}
	// updateReq takes the list fields raw: null clears one, leaving it out keeps it.
	updateReq struct {
		Body struct {
			AllowedEmailDomains    *string         `json:"allowedEmailDomains" doc:"A list of allowed email domains that users can use to authenticate with. This field is comma separated. Example: 'example.com,acme.com'"`
			DiscoveryURL           *string         `json:"discoveryURL" doc:"The URL of the OIDC discovery endpoint."`
			ConfigurationType      *string         `json:"configurationType" validate:"omitempty,oneof=custom discoveryURL" enum:"custom,discoveryURL" doc:"The configuration type to use for the OIDC configuration."`
			Issuer                 *string         `json:"issuer" doc:"The issuer for the OIDC configuration."`
			AuthorizationEndpoint  *string         `json:"authorizationEndpoint" doc:"The endpoint to use for OIDC authorization."`
			JwksURI                *string         `json:"jwksUri" doc:"The URL of the OIDC JWKS endpoint."`
			TokenEndpoint          *string         `json:"tokenEndpoint" doc:"The token endpoint to use for OIDC token exchange."`
			UserinfoEndpoint       *string         `json:"userinfoEndpoint" doc:"The userinfo endpoint to get user information from the OIDC provider."`
			ClientID               *string         `json:"clientId" doc:"The client ID to use for OIDC authentication."`
			ClientSecret           *string         `json:"clientSecret" doc:"The client secret to use for OIDC authentication."`
			IsActive               *bool           `json:"isActive" doc:"Whether to enable or disable this OIDC configuration."`
			MfaClaimName           *string         `json:"mfaClaimName" doc:"The ID token claim that tells whether the user completed MFA at the identity provider."`
			MfaAmrValues           json.RawMessage `json:"mfaAmrValues" doc:"Values of the MFA claim that count as MFA."`
			ManageGroupMemberships *bool           `json:"manageGroupMemberships" doc:"Whether to manage group memberships for the OIDC configuration."`
			GroupsClaimName        *string         `json:"groupsClaimName" doc:"The ID token claim group sync reads the user's groups from."`
			AdditionalScopes       json.RawMessage `json:"additionalScopes" doc:"Scopes to request beyond profile, email and openid."`
			JwtSignatureAlgorithm  *string         `json:"jwtSignatureAlgorithm" validate:"omitempty,oneof=RS256 HS256 RS512 EdDSA" enum:"RS256,HS256,RS512,EdDSA" doc:"The algorithm to use for JWT signature verification."`
		}
	}
)

const (
	maxClaimNameLength = 128
	maxAmrValueLength  = 64
	maxScopeLength     = 128
	maxListEntries     = 20
)

// RFC 6749 section 3.3: a scope token is printable ASCII without spaces, double quotes or backslashes.
var scopeToken = regexp.MustCompile(`^[\x21\x23-\x5B\x5D-\x7E]+$`)

// boundedText trims a value and checks it has between 1 and limit characters.
func boundedText(value string, limit int, field string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return "", errutil.Invalid("String must contain at least 1 character(s)", field)
	}
	if len([]rune(trimmed)) > limit {
		return "", errutil.Invalid(fmt.Sprintf("String must contain at most %d character(s)", limit), field)
	}
	return trimmed, nil
}

func claimName(value *string, field string) (*string, error) {
	if value == nil {
		return nil, nil
	}
	name, err := boundedText(*value, maxClaimNameLength, field)
	return &name, err
}

func amrValues(values []string) ([]string, error) {
	if len(values) > maxListEntries {
		return nil, errutil.Invalid(fmt.Sprintf("Array must contain at most %d element(s)", maxListEntries), "mfaAmrValues")
	}
	checked := make([]string, len(values))
	for i, value := range values {
		var err error
		if checked[i], err = boundedText(value, maxAmrValueLength, "mfaAmrValues"); err != nil {
			return nil, err
		}
	}
	return checked, nil
}

func scopes(values []string) ([]string, error) {
	if len(values) > maxListEntries {
		return nil, errutil.Invalid(fmt.Sprintf("Array must contain at most %d element(s)", maxListEntries), "additionalScopes")
	}
	checked := make([]string, len(values))
	for i, value := range values {
		scope, err := boundedText(value, maxScopeLength, "additionalScopes")
		if err != nil {
			return nil, err
		}
		if !scopeToken.MatchString(scope) {
			return nil, errutil.Invalid("A scope can't contain spaces, double quotes or backslashes", "additionalScopes")
		}
		checked[i] = scope
	}
	return checked, nil
}

// patchList reads a list field of an update: left out, null, or values for check to validate.
func patchList(raw json.RawMessage, field string, check func([]string) ([]string, error)) (models.NullableStrings, error) {
	if len(raw) == 0 {
		return models.NullableStrings{}, nil
	}
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return models.NullableStrings{Set: true}, nil
	}
	var values []string
	if err := json.Unmarshal(raw, &values); err != nil {
		return models.NullableStrings{}, errutil.Invalid("Expected array", field)
	}
	checked, err := check(values)
	return models.NullableStrings{Set: true, Value: checked}, err
}

// emailDomains trims the comma-separated domains and joins them with ", ".
func emailDomains(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return ""
	}
	entries := strings.Split(value, ",")
	for i := range entries {
		entries[i] = strings.TrimSpace(entries[i])
	}
	return strings.Join(entries, ", ")
}

func trimmed(value *string) *string {
	if value == nil {
		return nil
	}
	out := strings.TrimSpace(*value)
	return &out
}

// urlForAudit redacts a URL's path and query values; none stays as it is.
func urlForAudit(value *string) any {
	if value == nil {
		return nil
	}
	if *value == "" {
		return ""
	}
	return logurl.Sanitize(*value)
}

// requiredEndpoint is a setting a configuration type cannot do without.
type requiredEndpoint struct {
	value   *string
	field   string
	message string
}

// Register mounts the config routes; the caller supplies the /api/v1/sso/oidc prefix.
func (h *Handler) Register(r *route.Router) {
	configAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"OIDC SSO"}

	route.Register(r, route.Route[route.Empty, configView]{
		Method: http.MethodGet, Path: "/config",
		OperationID: "getOidcConfig", Tags: tags, RateLimit: route.ReadLimit, Auth: configAuth,
		Description: "Get OIDC config",
		Handler: func(ctx context.Context, _ *route.Empty) (*configView, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.GetConfig(ctx, actor)
			if err != nil {
				return nil, err
			}
			return &configView{sanitizedConfig: *toSanitized(view.Record), ClientID: view.ClientID, ClientSecret: view.ClientSecret}, nil
		},
	})

	route.Register(r, route.Route[updateReq, sanitizedConfig]{
		Method: http.MethodPatch, Path: "/config",
		OperationID: "updateOidcConfig", Tags: tags, RateLimit: route.WriteLimit, Auth: configAuth,
		Description: "Update OIDC config",
		Handler:     h.update,
	})

	route.Register(r, route.Route[createReq, sanitizedConfig]{
		Method: http.MethodPost, Path: "/config",
		OperationID: "createOidcConfig", Tags: tags, RateLimit: route.WriteLimit, Auth: configAuth,
		Description: "Create OIDC config",
		Handler:     h.create,
	})

	route.Register(r, route.Route[route.Empty, sanitizedConfig]{
		Method: http.MethodDelete, Path: "/config",
		OperationID: "deleteOidcConfig", Tags: tags, RateLimit: route.WriteLimit, Auth: configAuth,
		Description: "Delete OIDC config",
		Handler: func(ctx context.Context, _ *route.Empty) (*sanitizedConfig, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.DeleteConfig(ctx, actor)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				Event: auditlog.Event{Type: auditlog.EventTypeDeleteOidcConfig, Metadata: map[string]any{
					"oidcConfigId": result.Config.ID(), "organizationName": result.OrganizationName,
				}},
			})
			return toSanitized(result.Config.Record()), nil
		},
	})
}

func (h *Handler) create(ctx context.Context, req *createReq) (*sanitizedConfig, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	body := &req.Body
	settings := models.Settings{
		ConfigurationType:      models.ConfigurationType(body.ConfigurationType),
		DiscoveryURL:           trimmed(&body.DiscoveryURL),
		Issuer:                 trimmed(&body.Issuer),
		AuthorizationEndpoint:  trimmed(&body.AuthorizationEndpoint),
		TokenEndpoint:          trimmed(&body.TokenEndpoint),
		UserinfoEndpoint:       trimmed(&body.UserinfoEndpoint),
		JwksURI:                trimmed(&body.JwksURI),
		IsActive:               *body.IsActive,
		ManageGroupMemberships: body.ManageGroupMemberships,
		JwtSignatureAlgorithm:  body.JwtSignatureAlgorithm,
	}
	domains := emailDomains(body.AllowedEmailDomains)
	settings.AllowedEmailDomains = &domains
	if name, err := claimName(body.MfaClaimName, "mfaClaimName"); err != nil {
		return nil, err
	} else if name != nil {
		settings.MfaClaimName = *name
	}
	if body.MfaAmrValues != nil {
		if settings.MfaAmrValues, err = amrValues(*body.MfaAmrValues); err != nil {
			return nil, err
		}
	}
	if name, err := claimName(body.GroupsClaimName, "groupsClaimName"); err != nil {
		return nil, err
	} else if name != nil {
		settings.GroupsClaimName = *name
	}
	if body.AdditionalScopes != nil {
		if settings.AdditionalScopes, err = scopes(*body.AdditionalScopes); err != nil {
			return nil, err
		}
	}
	required := []requiredEndpoint{{settings.DiscoveryURL, "discoveryURL", "Discovery URL is required"}}
	if settings.ConfigurationType == models.ConfigurationCustom {
		required = []requiredEndpoint{
			{settings.Issuer, "issuer", "Issuer is required"},
			{settings.AuthorizationEndpoint, "authorizationEndpoint", "Authorization endpoint is required"},
			{settings.JwksURI, "jwksUri", "JWKS URI is required"},
			{settings.TokenEndpoint, "tokenEndpoint", "Token endpoint is required"},
			{settings.UserinfoEndpoint, "userinfoEndpoint", "Userinfo endpoint is required"},
		}
	}
	var missing []errutil.Issue
	for _, endpoint := range required {
		if *endpoint.value == "" {
			missing = append(missing, errutil.Issue{Code: "custom", Message: endpoint.message, Path: []any{endpoint.field}})
		}
	}
	if len(missing) > 0 {
		return nil, &errutil.ValidationError{Issues: missing}
	}

	result, err := h.svc.CreateConfig(ctx, actor, &service.CreateInput{
		Settings: settings, ClientID: strings.TrimSpace(*body.ClientID), ClientSecret: strings.TrimSpace(*body.ClientSecret),
	})
	if err != nil {
		return nil, err
	}
	rec := result.Config.Record()
	h.audit.Record(ctx, actor, &auditlog.RecordInput{
		Event: auditlog.Event{Type: auditlog.EventTypeCreateOidcConfig, Metadata: map[string]any{
			"oidcConfigId": rec.ID, "organizationName": result.OrganizationName,
			"configurationType": string(rec.ConfigurationType), "discoveryURL": urlForAudit(rec.DiscoveryURL),
			"issuer": urlForAudit(rec.Issuer), "authorizationEndpoint": urlForAudit(rec.AuthorizationEndpoint),
			"jwksUri": urlForAudit(rec.JwksURI), "tokenEndpoint": urlForAudit(rec.TokenEndpoint),
			"userinfoEndpoint": urlForAudit(rec.UserinfoEndpoint), "allowedEmailDomains": rec.AllowedEmailDomains,
			"isActive": rec.IsActive, "manageGroupMemberships": rec.ManageGroupMemberships,
			"jwtSignatureAlgorithm": rec.JwtSignatureAlgorithm, "mfaClaimName": rec.MfaClaimName,
			"mfaAmrValues": rec.MfaAmrValues, "groupsClaimName": rec.GroupsClaimName, "additionalScopes": rec.AdditionalScopes,
		}},
	})
	h.telemetry.Record(ctx, eventSSOConfigured, map[string]any{"provider": "oidc", "action": "create", "orgId": actor.OrgID})
	return toSanitized(rec), nil
}

func (h *Handler) update(ctx context.Context, req *updateReq) (*sanitizedConfig, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	body := &req.Body
	patch := models.Patch{
		ConfigurationType: (*models.ConfigurationType)(body.ConfigurationType),
		DiscoveryURL:      trimmed(body.DiscoveryURL), Issuer: trimmed(body.Issuer),
		AuthorizationEndpoint: trimmed(body.AuthorizationEndpoint), TokenEndpoint: trimmed(body.TokenEndpoint),
		UserinfoEndpoint: trimmed(body.UserinfoEndpoint), JwksURI: trimmed(body.JwksURI),
		IsActive: body.IsActive, ManageGroupMemberships: body.ManageGroupMemberships,
		JwtSignatureAlgorithm: body.JwtSignatureAlgorithm,
	}
	if body.AllowedEmailDomains != nil {
		domains := emailDomains(*body.AllowedEmailDomains)
		patch.AllowedEmailDomains = &domains
	}
	if patch.MfaClaimName, err = claimName(body.MfaClaimName, "mfaClaimName"); err != nil {
		return nil, err
	}
	if patch.MfaAmrValues, err = patchList(body.MfaAmrValues, "mfaAmrValues", amrValues); err != nil {
		return nil, err
	}
	if patch.GroupsClaimName, err = claimName(body.GroupsClaimName, "groupsClaimName"); err != nil {
		return nil, err
	}
	if patch.AdditionalScopes, err = patchList(body.AdditionalScopes, "additionalScopes", scopes); err != nil {
		return nil, err
	}

	// The audit event carries the body as parsed: only the fields the caller sent.
	metadata := map[string]any{}
	for field, value := range map[string]*string{
		"discoveryURL": patch.DiscoveryURL, "issuer": patch.Issuer, "authorizationEndpoint": patch.AuthorizationEndpoint,
		"jwksUri": patch.JwksURI, "tokenEndpoint": patch.TokenEndpoint, "userinfoEndpoint": patch.UserinfoEndpoint,
	} {
		if value != nil {
			metadata[field] = urlForAudit(value)
		}
	}
	for field, value := range map[string]*string{
		"configurationType": body.ConfigurationType, "allowedEmailDomains": patch.AllowedEmailDomains,
		"jwtSignatureAlgorithm": patch.JwtSignatureAlgorithm, "mfaClaimName": patch.MfaClaimName,
		"groupsClaimName": patch.GroupsClaimName,
	} {
		if value != nil {
			metadata[field] = *value
		}
	}
	if patch.IsActive != nil {
		metadata["isActive"] = *patch.IsActive
	}
	if patch.ManageGroupMemberships != nil {
		metadata["manageGroupMemberships"] = *patch.ManageGroupMemberships
	}
	if patch.MfaAmrValues.Set {
		metadata["mfaAmrValues"] = patch.MfaAmrValues.Value
	}
	if patch.AdditionalScopes.Set {
		metadata["additionalScopes"] = patch.AdditionalScopes.Value
	}

	result, err := h.svc.UpdateConfig(ctx, actor, &service.UpdateInput{
		Patch: patch, ClientID: trimmed(body.ClientID), ClientSecret: trimmed(body.ClientSecret),
	})
	if err != nil {
		return nil, err
	}
	metadata["oidcConfigId"] = result.Config.ID()
	metadata["organizationName"] = result.OrganizationName
	metadata["clientCredentialsUpdated"] = body.ClientID != nil || body.ClientSecret != nil
	metadata["ssoEnforcementDisabled"] = result.SsoEnforcementDisabled
	h.audit.Record(ctx, actor, &auditlog.RecordInput{
		Event: auditlog.Event{Type: auditlog.EventTypeUpdateOidcConfig, Metadata: metadata},
	})
	h.telemetry.Record(ctx, eventSSOConfigured, map[string]any{"provider": "oidc", "action": "update", "orgId": actor.OrgID})
	return toSanitized(result.Config.Record()), nil
}
