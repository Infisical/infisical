// Package handler exposes an org's SAML sign-in config over HTTP.
// Spec: backend/src/domains/platform/user-federation/ee/router/saml-config-router.ts.
package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/logurl"
	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/service"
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

type configView struct {
	ID                 uuid.UUID  `json:"id"`
	Organization       uuid.UUID  `json:"organization"`
	OrgID              uuid.UUID  `json:"orgId"`
	AuthProvider       string     `json:"authProvider"`
	IsActive           bool       `json:"isActive"`
	EntryPoint         string     `json:"entryPoint"`
	Issuer             string     `json:"issuer"`
	Cert               string     `json:"cert"`
	LastUsed           *time.Time `json:"lastUsed"`
	EnableGroupSync    bool       `json:"enableGroupSync"`
	MfaSignalAttribute *string    `json:"mfaSignalAttribute"`
	MfaAuthnContexts   []string   `json:"mfaAuthnContexts"`
	MfaAttributeValues []string   `json:"mfaAttributeValues"`
	AcsURL             string     `json:"acsUrl" doc:"The Assertion Consumer Service URL to enter in the identity provider."`
	SpEntityID         string     `json:"spEntityId" doc:"The service provider entity ID (audience) to enter in the identity provider."`
}

// sanitizedConfig is a stored config without its encrypted columns.
type sanitizedConfig struct {
	ID                 uuid.UUID  `json:"id"`
	OrgID              uuid.UUID  `json:"orgId"`
	IsActive           bool       `json:"isActive"`
	LastUsed           *time.Time `json:"lastUsed"`
	CreatedAt          time.Time  `json:"createdAt"`
	UpdatedAt          time.Time  `json:"updatedAt"`
	AuthProvider       string     `json:"authProvider"`
	MfaSignalAttribute *string    `json:"mfaSignalAttribute"`
	MfaAuthnContexts   []string   `json:"mfaAuthnContexts"`
	MfaAttributeValues []string   `json:"mfaAttributeValues"`
}

func toSanitized(rec *models.Record) *sanitizedConfig {
	return &sanitizedConfig{
		ID: rec.ID, OrgID: rec.OrgID, IsActive: rec.IsActive, LastUsed: rec.LastUsed, CreatedAt: rec.CreatedAt,
		UpdatedAt: rec.UpdatedAt, AuthProvider: string(rec.AuthProvider), MfaSignalAttribute: rec.MfaSignalAttribute,
		MfaAuthnContexts: rec.MfaAuthnContexts, MfaAttributeValues: rec.MfaAttributeValues,
	}
}

type (
	createReq struct {
		Body struct {
			AuthProvider       string    `json:"authProvider" validate:"required,oneof=okta-saml azure-saml jumpcloud-saml google-saml keycloak-saml auth0-saml" enum:"okta-saml,azure-saml,jumpcloud-saml,google-saml,keycloak-saml,auth0-saml" doc:"Authentication provider to use for SAML authentication."`
			IsActive           *bool     `json:"isActive" validate:"required" doc:"Whether to enable or disable this SAML configuration."`
			EntryPoint         *string   `json:"entryPoint" validate:"required" doc:"The entry point for the SAML authentication. This is the URL that the user will be redirected to after they have authenticated with the SAML provider."`
			Issuer             *string   `json:"issuer" validate:"required" doc:"The SAML provider issuer URL or entity ID."`
			Cert               *string   `json:"cert" validate:"required" doc:"The certificate to use for SAML authentication."`
			EnableGroupSync    *bool     `json:"enableGroupSync" doc:"Whether to sync the user's groups from the SAML provider on sign-in."`
			MfaSignalAttribute *string   `json:"mfaSignalAttribute" doc:"The SAML attribute whose value tells whether the user completed MFA at the identity provider."`
			MfaAuthnContexts   *[]string `json:"mfaAuthnContexts" doc:"AuthnContextClassRef values that count as MFA."`
			MfaAttributeValues *[]string `json:"mfaAttributeValues" doc:"Values of the MFA signal attribute that count as MFA."`
		}
	}
	// updateReq takes the MFA fields raw: null clears one, leaving it out keeps it.
	updateReq struct {
		Body struct {
			AuthProvider       *string         `json:"authProvider" validate:"omitempty,oneof=okta-saml azure-saml jumpcloud-saml google-saml keycloak-saml auth0-saml" enum:"okta-saml,azure-saml,jumpcloud-saml,google-saml,keycloak-saml,auth0-saml" doc:"Authentication provider to use for SAML authentication."`
			IsActive           *bool           `json:"isActive" doc:"Whether to enable or disable this SAML configuration."`
			EntryPoint         *string         `json:"entryPoint" doc:"The entry point for the SAML authentication."`
			Issuer             *string         `json:"issuer" doc:"The SAML provider issuer URL or entity ID."`
			Cert               *string         `json:"cert" doc:"The certificate to use for SAML authentication."`
			EnableGroupSync    *bool           `json:"enableGroupSync" doc:"Whether to sync the user's groups from the SAML provider on sign-in."`
			MfaSignalAttribute json.RawMessage `json:"mfaSignalAttribute" doc:"The SAML attribute whose value tells whether the user completed MFA at the identity provider."`
			MfaAuthnContexts   json.RawMessage `json:"mfaAuthnContexts" doc:"AuthnContextClassRef values that count as MFA."`
			MfaAttributeValues json.RawMessage `json:"mfaAttributeValues" doc:"Values of the MFA signal attribute that count as MFA."`
		}
	}
)

const (
	maxMfaValueLength = 512
	maxMfaValues      = 20
)

// mfaSignal trims and checks the signal attribute name.
func mfaSignal(value *string, field string) (*string, error) {
	if value == nil {
		return nil, nil
	}
	trimmed := strings.TrimSpace(*value)
	if trimmed == "" {
		return nil, errutil.Invalid("String must contain at least 1 character(s)", field)
	}
	if len([]rune(trimmed)) > maxMfaValueLength {
		return nil, errutil.Invalid(fmt.Sprintf("String must contain at most %d character(s)", maxMfaValueLength), field)
	}
	return &trimmed, nil
}

// mfaValues trims and checks a list of MFA contexts or attribute values.
func mfaValues(values []string, field string) ([]string, error) {
	if len(values) > maxMfaValues {
		return nil, errutil.Invalid(fmt.Sprintf("Array must contain at most %d element(s)", maxMfaValues), field)
	}
	trimmed := make([]string, len(values))
	for i, value := range values {
		checked, err := mfaSignal(&value, field)
		if err != nil {
			return nil, err
		}
		trimmed[i] = *checked
	}
	return trimmed, nil
}

func isSent(raw json.RawMessage) bool { return len(raw) > 0 }

func isNull(raw json.RawMessage) bool { return bytes.Equal(bytes.TrimSpace(raw), []byte("null")) }

func patchSignal(raw json.RawMessage, field string) (models.NullableString, error) {
	if !isSent(raw) || isNull(raw) {
		return models.NullableString{Set: isSent(raw)}, nil
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return models.NullableString{}, errutil.Invalid("Expected string", field)
	}
	checked, err := mfaSignal(&value, field)
	return models.NullableString{Set: true, Value: checked}, err
}

func patchValues(raw json.RawMessage, field string) (models.NullableStrings, error) {
	if !isSent(raw) || isNull(raw) {
		return models.NullableStrings{Set: isSent(raw)}, nil
	}
	var values []string
	if err := json.Unmarshal(raw, &values); err != nil {
		return models.NullableStrings{}, errutil.Invalid("Expected array", field)
	}
	checked, err := mfaValues(values, field)
	return models.NullableStrings{Set: true, Value: checked}, err
}

func trimmed(value *string) *string {
	if value == nil {
		return nil
	}
	out := strings.TrimSpace(*value)
	return &out
}

// Register mounts the config routes; the caller supplies the /api/v1/sso/saml prefix.
func (h *Handler) Register(r *route.Router) { h.register(r, false) }

// RegisterLegacy mounts the deprecated aliases under /api/v1/sso, which have no delete and no operationIds.
func (h *Handler) RegisterLegacy(r *route.Router) { h.register(r, true) }

func (h *Handler) register(r *route.Router, legacy bool) {
	writeAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"SAML SSO"}
	operationID := func(id string) string {
		if legacy {
			return ""
		}
		return id
	}
	describe := func(description string) string {
		if legacy {
			return "Deprecated: use /api/v1/sso/saml/config instead. " + description
		}
		return description
	}

	route.Register(r, route.Route[route.Empty, configView]{
		Method: http.MethodGet, Path: "/config",
		OperationID: operationID("getSamlConfig"), Tags: tags, RateLimit: route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Description: describe("Get SAML config"),
		Handler: func(ctx context.Context, _ *route.Empty) (*configView, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.GetConfig(ctx, actor)
			if err != nil {
				return nil, err
			}
			rec := view.Record
			return &configView{
				ID: rec.ID, Organization: rec.OrgID, OrgID: rec.OrgID, AuthProvider: string(rec.AuthProvider),
				IsActive: rec.IsActive, EntryPoint: view.EntryPoint, Issuer: view.Issuer, Cert: view.Cert,
				LastUsed: rec.LastUsed, EnableGroupSync: rec.EnableGroupSync, MfaSignalAttribute: rec.MfaSignalAttribute,
				MfaAuthnContexts: rec.MfaAuthnContexts, MfaAttributeValues: rec.MfaAttributeValues,
				AcsURL: view.AcsURL, SpEntityID: view.SpEntityID,
			}, nil
		},
	})

	route.Register(r, route.Route[createReq, sanitizedConfig]{
		Method: http.MethodPost, Path: "/config",
		OperationID: operationID("createSamlConfig"), Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Description: describe("Create SAML config"),
		Handler: func(ctx context.Context, req *createReq) (*sanitizedConfig, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			body := &req.Body
			in := &service.CreateInput{
				AuthProvider: models.Provider(body.AuthProvider), IsActive: *body.IsActive,
				EntryPoint: strings.TrimSpace(*body.EntryPoint), Issuer: strings.TrimSpace(*body.Issuer),
				Cert: strings.TrimSpace(*body.Cert), EnableGroupSync: body.EnableGroupSync != nil && *body.EnableGroupSync,
			}
			// The audit event carries the body as parsed: only the fields the caller sent.
			metadata := map[string]any{
				"authProvider": body.AuthProvider, "isActive": in.IsActive, "issuer": in.Issuer,
			}
			if in.EntryPoint != "" {
				metadata["entryPoint"] = logurl.Sanitize(in.EntryPoint)
			} else {
				metadata["entryPoint"] = ""
			}
			if in.MfaSignalAttribute, err = mfaSignal(body.MfaSignalAttribute, "mfaSignalAttribute"); err != nil {
				return nil, err
			}
			if body.MfaAuthnContexts != nil {
				if in.MfaAuthnContexts, err = mfaValues(*body.MfaAuthnContexts, "mfaAuthnContexts"); err != nil {
					return nil, err
				}
			}
			if body.MfaAttributeValues != nil {
				if in.MfaAttributeValues, err = mfaValues(*body.MfaAttributeValues, "mfaAttributeValues"); err != nil {
					return nil, err
				}
			}
			if body.EnableGroupSync != nil {
				metadata["enableGroupSync"] = in.EnableGroupSync
			}
			if in.MfaSignalAttribute != nil {
				metadata["mfaSignalAttribute"] = *in.MfaSignalAttribute
			}
			if in.MfaAuthnContexts != nil {
				metadata["mfaAuthnContexts"] = in.MfaAuthnContexts
			}
			if in.MfaAttributeValues != nil {
				metadata["mfaAttributeValues"] = in.MfaAttributeValues
			}
			result, err := h.svc.CreateConfig(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			metadata["samlConfigId"] = result.Config.ID()
			metadata["organizationName"] = result.OrganizationName
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				Event: auditlog.Event{Type: auditlog.EventTypeCreateSamlConfig, Metadata: metadata},
			})
			h.telemetry.Record(ctx, eventSSOConfigured, map[string]any{
				"provider": body.AuthProvider, "action": "create", "orgId": actor.OrgID,
			})
			return toSanitized(result.Config.Record()), nil
		},
	})

	route.Register(r, route.Route[updateReq, sanitizedConfig]{
		Method: http.MethodPatch, Path: "/config",
		OperationID: operationID("updateSamlConfig"), Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Description: describe("Update SAML config"),
		Handler: func(ctx context.Context, req *updateReq) (*sanitizedConfig, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			body := &req.Body
			in := &service.UpdateInput{
				IsActive: body.IsActive, EntryPoint: trimmed(body.EntryPoint), Issuer: trimmed(body.Issuer),
				Cert: trimmed(body.Cert), EnableGroupSync: body.EnableGroupSync,
			}
			metadata := map[string]any{}
			provider := "saml"
			if body.AuthProvider != nil {
				provider = *body.AuthProvider
				in.AuthProvider = (*models.Provider)(body.AuthProvider)
				metadata["authProvider"] = provider
			}
			if in.IsActive != nil {
				metadata["isActive"] = *in.IsActive
			}
			if in.EntryPoint != nil {
				metadata["entryPoint"] = *in.EntryPoint
				if *in.EntryPoint != "" {
					metadata["entryPoint"] = logurl.Sanitize(*in.EntryPoint)
				}
			}
			if in.Issuer != nil {
				metadata["issuer"] = *in.Issuer
			}
			if in.MfaSignalAttribute, err = patchSignal(body.MfaSignalAttribute, "mfaSignalAttribute"); err != nil {
				return nil, err
			}
			if in.MfaAuthnContexts, err = patchValues(body.MfaAuthnContexts, "mfaAuthnContexts"); err != nil {
				return nil, err
			}
			if in.MfaAttributeValues, err = patchValues(body.MfaAttributeValues, "mfaAttributeValues"); err != nil {
				return nil, err
			}
			if in.MfaSignalAttribute.Set {
				metadata["mfaSignalAttribute"] = in.MfaSignalAttribute.Value
			}
			if in.MfaAuthnContexts.Set {
				metadata["mfaAuthnContexts"] = in.MfaAuthnContexts.Value
			}
			if in.MfaAttributeValues.Set {
				metadata["mfaAttributeValues"] = in.MfaAttributeValues.Value
			}
			result, err := h.svc.UpdateConfig(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			metadata["samlConfigId"] = result.Config.ID()
			metadata["organizationName"] = result.OrganizationName
			metadata["enableGroupSync"] = result.Config.SyncsGroups()
			metadata["certUpdated"] = in.Cert != nil
			metadata["ssoEnforcementDisabled"] = result.SsoEnforcementDisabled
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				Event: auditlog.Event{Type: auditlog.EventTypeUpdateSamlConfig, Metadata: metadata},
			})
			h.telemetry.Record(ctx, eventSSOConfigured, map[string]any{
				"provider": provider, "action": "update", "orgId": actor.OrgID,
			})
			return toSanitized(result.Config.Record()), nil
		},
	})

	if legacy {
		return
	}
	route.Register(r, route.Route[route.Empty, sanitizedConfig]{
		Method: http.MethodDelete, Path: "/config",
		OperationID: "deleteSamlConfig", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Description: "Delete SAML config",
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
				Event: auditlog.Event{Type: auditlog.EventTypeDeleteSamlConfig, Metadata: map[string]any{
					"samlConfigId": result.Config.ID(), "organizationName": result.OrganizationName,
				}},
			})
			return toSanitized(result.Config.Record()), nil
		},
	})
}
