// Package handler exposes an org's LDAP sign-in config and its group maps over HTTP.
// Spec: backend/src/domains/platform/user-federation/ee/router/ldap-config-router.ts.
package handler

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/service"
	"github.com/infisical/api/internal/domain/platform/userfederation/logurl"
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

const (
	eventSSOConfigured = "SSO Configured"

	defaultUniqueUserAttribute = "uidNumber"
	defaultSearchFilter        = "(uid={{username}})"
	defaultGroupSearchFilter   = "(|(memberUid={{.Username}})(member={{.UserDN}})(uniqueMember={{.UserDN}}))"

	maxText        = 255
	maxCredential  = 1024
	maxCertificate = 65536
)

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
	ID                  uuid.UUID `json:"id"`
	OrgID               uuid.UUID `json:"orgId"`
	IsActive            bool      `json:"isActive"`
	URL                 string    `json:"url"`
	SearchBase          string    `json:"searchBase"`
	SearchFilter        string    `json:"searchFilter"`
	CreatedAt           time.Time `json:"createdAt"`
	UpdatedAt           time.Time `json:"updatedAt"`
	GroupSearchBase     string    `json:"groupSearchBase"`
	GroupSearchFilter   string    `json:"groupSearchFilter"`
	UniqueUserAttribute string    `json:"uniqueUserAttribute"`
}

func toSanitized(rec *models.Record) *sanitizedConfig {
	return &sanitizedConfig{
		ID: rec.ID, OrgID: rec.OrgID, IsActive: rec.IsActive, URL: rec.URL, SearchBase: rec.SearchBase,
		SearchFilter: rec.SearchFilter, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
		GroupSearchBase: rec.GroupSearchBase, GroupSearchFilter: rec.GroupSearchFilter,
		UniqueUserAttribute: rec.UniqueUserAttribute,
	}
}

// configView is the config as an admin sees it, with the bind credentials and certificates.
type configView struct {
	ID                      uuid.UUID `json:"id"`
	OrgID                   uuid.UUID `json:"orgId"`
	Organization            uuid.UUID `json:"organization"`
	IsActive                bool      `json:"isActive"`
	URL                     string    `json:"url"`
	BindDN                  string    `json:"bindDN"`
	BindPass                string    `json:"bindPass"`
	UniqueUserAttribute     string    `json:"uniqueUserAttribute"`
	SearchBase              string    `json:"searchBase"`
	SearchFilter            string    `json:"searchFilter"`
	GroupSearchBase         string    `json:"groupSearchBase"`
	GroupSearchFilter       string    `json:"groupSearchFilter"`
	CaCert                  string    `json:"caCert"`
	ClientCertificate       string    `json:"clientCertificate"`
	HasClientKeyCertificate bool      `json:"hasClientKeyCertificate"`
}

type groupWire struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
	Slug string    `json:"slug"`
}

type groupMapView struct {
	ID           uuid.UUID `json:"id" doc:"The ID of the LDAP group mapping."`
	LdapConfigID uuid.UUID `json:"ldapConfigId" doc:"The ID of the LDAP config the group mapping belongs to."`
	LdapGroupCN  string    `json:"ldapGroupCN" doc:"The common name (CN) of the LDAP group to map, such as 'engineering'."`
	Group        groupWire `json:"group"`
}

type groupMapRow struct {
	ID           uuid.UUID `json:"id"`
	LdapConfigID uuid.UUID `json:"ldapConfigId"`
	LdapGroupCN  string    `json:"ldapGroupCN"`
	GroupID      uuid.UUID `json:"groupId"`
}

func toGroupMapRow(groupMap *models.GroupMap) *groupMapRow {
	return &groupMapRow{ID: groupMap.ID, LdapConfigID: groupMap.LdapConfigID, LdapGroupCN: groupMap.LdapGroupCN, GroupID: groupMap.GroupID}
}

type (
	createReq struct {
		Body struct {
			IsActive             *bool   `json:"isActive" validate:"required" doc:"Whether to enable or disable this LDAP configuration."`
			URL                  *string `json:"url" validate:"required" doc:"The LDAP server to connect to such as 'ldap://ldap.your-org.com', 'ldaps://ldap.myorg.com:636' (for connection over SSL/TLS), etc."`
			BindDN               *string `json:"bindDN" validate:"required" doc:"The distinguished name of the object to bind when performing the user search such as 'cn=infisical,ou=Users,dc=acme,dc=com'"`
			BindPass             *string `json:"bindPass" validate:"required" doc:"The password to use along with Bind DN when performing the user search."`
			UniqueUserAttribute  *string `json:"uniqueUserAttribute" doc:"The attribute to use as the unique identifier of LDAP users such as 'sAMAccountName', 'cn', 'uid', 'objectGUID'. If left blank, defaults to uidNumber"`
			SearchBase           *string `json:"searchBase" validate:"required" doc:"The base DN to use for the user search such as 'ou=Users,dc=acme,dc=com'"`
			SearchFilter         *string `json:"searchFilter" doc:"The template used to construct the LDAP user search filter."`
			GroupSearchBase      *string `json:"groupSearchBase" validate:"required" doc:"LDAP search base to use for group membership search such as 'ou=Groups,dc=acme,dc=com'"`
			GroupSearchFilter    *string `json:"groupSearchFilter" doc:"The template used when constructing the group membership query."`
			CaCert               *string `json:"caCert" doc:"The CA certificate to use when verifying the LDAP server certificate."`
			ClientCertificate    *string `json:"clientCertificate" doc:"PEM-encoded client certificate presented during the TLS handshake for mutual TLS (mTLS). Must be provided together with clientKeyCertificate."`
			ClientKeyCertificate *string `json:"clientKeyCertificate" doc:"PEM-encoded private key matching the client certificate, used during the TLS handshake for mutual TLS (mTLS). Must be provided together with clientCertificate."`
		}
	}
	updateReq struct {
		Body struct {
			IsActive             *bool   `json:"isActive" doc:"Whether to enable or disable this LDAP configuration."`
			URL                  *string `json:"url" doc:"The LDAP server to connect to."`
			BindDN               *string `json:"bindDN" doc:"The distinguished name of object to bind when performing the user search."`
			BindPass             *string `json:"bindPass" doc:"The password to use along with Bind DN when performing the user search."`
			UniqueUserAttribute  *string `json:"uniqueUserAttribute" doc:"The attribute to use as the unique identifier of LDAP users."`
			SearchBase           *string `json:"searchBase" doc:"The base DN to use for the user search."`
			SearchFilter         *string `json:"searchFilter" doc:"The template used to construct the LDAP user search filter."`
			GroupSearchBase      *string `json:"groupSearchBase" doc:"LDAP search base to use for group membership search."`
			GroupSearchFilter    *string `json:"groupSearchFilter" doc:"The template used when constructing the group membership query."`
			CaCert               *string `json:"caCert" doc:"The CA certificate to use when verifying the LDAP server certificate."`
			ClientCertificate    *string `json:"clientCertificate" doc:"PEM-encoded client certificate for mutual TLS (mTLS)."`
			ClientKeyCertificate *string `json:"clientKeyCertificate" doc:"PEM-encoded private key matching the client certificate."`
		}
	}
	testConnectionReq struct {
		Body struct {
			URL                  *string `json:"url" validate:"required"`
			BindDN               *string `json:"bindDN" validate:"required"`
			BindPass             *string `json:"bindPass" validate:"required"`
			CaCert               *string `json:"caCert" validate:"required"`
			ClientCertificate    *string `json:"clientCertificate"`
			ClientKeyCertificate *string `json:"clientKeyCertificate"`
		}
	}
	listGroupMapsReq struct {
		ConfigID string `path:"configId" validate:"uuid" doc:"The ID of the LDAP config the group mapping belongs to."`
	}
	createGroupMapReq struct {
		ConfigID string `path:"configId" validate:"uuid" doc:"The ID of the LDAP config the group mapping belongs to."`
		Body     struct {
			LdapGroupCN *string `json:"ldapGroupCN" validate:"required" doc:"The common name (CN) of the LDAP group to map, such as 'engineering'."`
			GroupSlug   *string `json:"groupSlug" validate:"required" doc:"The slug of the Infisical group that members of the LDAP group are added to."`
		}
	}
	deleteGroupMapReq struct {
		ConfigID   string `path:"configId" validate:"uuid" doc:"The ID of the LDAP config the group mapping belongs to."`
		GroupMapID string `path:"groupMapId" validate:"uuid" doc:"The ID of the LDAP group mapping."`
	}
)

// textField is one trimmed string of a request body, checked against the length Zod allows.
type textField struct {
	name  string
	value *string
	min   int
	max   int
}

// trimmed trims every present field in place and reports the ones outside their length bounds,
// all at once, as Zod does.
func trimmed(fields ...textField) error {
	var issues []errutil.Issue
	for _, field := range fields {
		if field.value == nil {
			continue
		}
		*field.value = strings.TrimSpace(*field.value)
		length := len(utf16.Encode([]rune(*field.value)))
		switch {
		case length < field.min:
			issues = append(issues, errutil.Issue{
				Code: "too_small", Path: []any{field.name},
				Message: fmt.Sprintf("String must contain at least %d character(s)", field.min),
			})
		case length > field.max:
			issues = append(issues, errutil.Issue{
				Code: "too_big", Path: []any{field.name},
				Message: fmt.Sprintf("String must contain at most %d character(s)", field.max),
			})
		}
	}
	if len(issues) > 0 {
		return &errutil.ValidationError{Issues: issues}
	}
	return nil
}

func orDefault(value *string, fallback string) string {
	if value == nil {
		return fallback
	}
	return *value
}

// Register mounts the routes. The legacy mount (/api/v1/ldap) has no delete route and no
// operationIds, and says where the routes moved.
func (h *Handler) Register(r *route.Router, legacy bool) {
	configAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"LDAP SSO"}
	operationID := func(id string) string {
		if legacy {
			return ""
		}
		return id
	}
	describe := func(description string) string {
		if legacy {
			return "Deprecated: use /api/v1/sso/ldap/config instead. " + description
		}
		return description
	}

	route.Register(r, route.Route[route.Empty, configView]{
		Method: http.MethodGet, Path: "/config",
		OperationID: operationID("getLdapConfig"), Tags: tags, RateLimit: route.ReadLimit, Auth: configAuth,
		Description: describe("Get LDAP config"),
		Handler:     h.get,
	})
	route.Register(r, route.Route[createReq, sanitizedConfig]{
		Method: http.MethodPost, Path: "/config",
		OperationID: operationID("createLdapConfig"), Tags: tags, RateLimit: route.WriteLimit, Auth: configAuth,
		Description: describe("Create LDAP config"),
		Handler:     h.create,
	})
	route.Register(r, route.Route[updateReq, sanitizedConfig]{
		Method: http.MethodPatch, Path: "/config",
		OperationID: operationID("updateLdapConfig"), Tags: tags, RateLimit: route.WriteLimit, Auth: configAuth,
		Description: describe("Update LDAP config"),
		Handler:     h.update,
	})
	if !legacy {
		route.Register(r, route.Route[route.Empty, sanitizedConfig]{
			Method: http.MethodDelete, Path: "/config",
			OperationID: "deleteLdapConfig", Tags: tags, RateLimit: route.WriteLimit, Auth: configAuth,
			Description: "Delete LDAP config",
			Handler:     h.delete,
		})
	}
	route.Register(r, route.Route[listGroupMapsReq, []groupMapView]{
		Method: http.MethodGet, Path: "/config/{configId}/group-maps",
		OperationID: operationID("listLdapGroupMaps"), Tags: tags, RateLimit: route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Description: describe("List LDAP group mappings"),
		Handler:     h.listGroupMaps,
	})
	route.Register(r, route.Route[createGroupMapReq, groupMapRow]{
		Method: http.MethodPost, Path: "/config/{configId}/group-maps",
		OperationID: operationID("createLdapGroupMap"), Tags: tags, RateLimit: route.WriteLimit, Auth: configAuth,
		Description: describe("Create LDAP group mapping"),
		Handler:     h.createGroupMap,
	})
	route.Register(r, route.Route[deleteGroupMapReq, groupMapRow]{
		Method: http.MethodDelete, Path: "/config/{configId}/group-maps/{groupMapId}",
		OperationID: operationID("deleteLdapGroupMap"), Tags: tags, RateLimit: route.WriteLimit, Auth: configAuth,
		Description: describe("Delete LDAP group mapping"),
		Handler:     h.deleteGroupMap,
	})
	route.Register(r, route.Route[testConnectionReq, bool]{
		Method: http.MethodPost, Path: "/config/test-connection",
		OperationID: operationID("testLdapConnection"), RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT),
		Hidden:  true,
		Handler: h.testConnection,
	})
}

func (h *Handler) get(ctx context.Context, _ *route.Empty) (*configView, error) {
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
		ID: rec.ID, OrgID: rec.OrgID, Organization: rec.OrgID, IsActive: rec.IsActive, URL: rec.URL,
		BindDN: view.BindDN, BindPass: view.BindPass, UniqueUserAttribute: rec.UniqueUserAttribute,
		SearchBase: rec.SearchBase, SearchFilter: rec.SearchFilter, GroupSearchBase: rec.GroupSearchBase,
		GroupSearchFilter: rec.GroupSearchFilter, CaCert: view.CaCert, ClientCertificate: view.ClientCertificate,
		HasClientKeyCertificate: view.HasClientKeyCertificate,
	}, nil
}

func (h *Handler) create(ctx context.Context, req *createReq) (*sanitizedConfig, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	body := &req.Body
	err = trimmed(
		textField{"url", body.URL, 0, maxText},
		textField{"bindDN", body.BindDN, 0, maxCredential},
		textField{"bindPass", body.BindPass, 0, maxCredential},
		textField{"uniqueUserAttribute", body.UniqueUserAttribute, 0, maxText},
		textField{"searchBase", body.SearchBase, 0, maxText},
		textField{"searchFilter", body.SearchFilter, 0, maxText},
		textField{"groupSearchBase", body.GroupSearchBase, 0, maxText},
		textField{"groupSearchFilter", body.GroupSearchFilter, 0, maxText},
		textField{"caCert", body.CaCert, 0, maxCertificate},
		textField{"clientCertificate", body.ClientCertificate, 0, maxCertificate},
		textField{"clientKeyCertificate", body.ClientKeyCertificate, 0, maxCertificate},
	)
	if err != nil {
		return nil, err
	}
	settings := models.Settings{
		IsActive: *body.IsActive, URL: *body.URL, SearchBase: *body.SearchBase,
		SearchFilter:        orDefault(body.SearchFilter, defaultSearchFilter),
		GroupSearchBase:     *body.GroupSearchBase,
		GroupSearchFilter:   orDefault(body.GroupSearchFilter, defaultGroupSearchFilter),
		UniqueUserAttribute: orDefault(body.UniqueUserAttribute, defaultUniqueUserAttribute),
	}
	result, err := h.svc.CreateConfig(ctx, actor, &service.CreateInput{
		Settings: settings, BindDN: *body.BindDN, BindPass: *body.BindPass,
		CaCert: orDefault(body.CaCert, ""), ClientCertificate: orDefault(body.ClientCertificate, ""),
		ClientKeyCertificate: orDefault(body.ClientKeyCertificate, ""),
	})
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &auditlog.RecordInput{
		Event: auditlog.Event{Type: auditlog.EventTypeCreateLdapConfig, Metadata: map[string]any{
			"ldapConfigId": result.Config.ID(), "organizationName": result.OrganizationName,
			"isActive": settings.IsActive, "url": urlForAudit(settings.URL), "bindDN": *body.BindDN,
			"searchBase": settings.SearchBase, "searchFilter": settings.SearchFilter,
			"uniqueUserAttribute": settings.UniqueUserAttribute, "groupSearchBase": settings.GroupSearchBase,
			"groupSearchFilter": settings.GroupSearchFilter,
		}},
	})
	h.telemetry.Record(ctx, eventSSOConfigured, map[string]any{"provider": "ldap", "action": "create", "orgId": actor.OrgID})
	return toSanitized(result.Config.Record()), nil
}

// urlForAudit drops what a server URL can carry in its userinfo or query. An empty URL stays empty.
func urlForAudit(url string) string {
	if url == "" {
		return url
	}
	return logurl.Sanitize(url)
}

func (h *Handler) update(ctx context.Context, req *updateReq) (*sanitizedConfig, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	body := &req.Body
	err = trimmed(
		textField{"url", body.URL, 0, maxText},
		textField{"bindDN", body.BindDN, 0, maxCredential},
		textField{"bindPass", body.BindPass, 0, maxCredential},
		textField{"uniqueUserAttribute", body.UniqueUserAttribute, 0, maxText},
		textField{"searchBase", body.SearchBase, 0, maxText},
		textField{"searchFilter", body.SearchFilter, 0, maxText},
		textField{"groupSearchBase", body.GroupSearchBase, 0, maxText},
		textField{"groupSearchFilter", body.GroupSearchFilter, 0, maxText},
		textField{"caCert", body.CaCert, 0, maxCertificate},
		textField{"clientCertificate", body.ClientCertificate, 0, maxCertificate},
		textField{"clientKeyCertificate", body.ClientKeyCertificate, 0, maxCertificate},
	)
	if err != nil {
		return nil, err
	}
	result, err := h.svc.UpdateConfig(ctx, actor, &service.UpdateInput{
		IsActive: body.IsActive, URL: body.URL, SearchBase: body.SearchBase, SearchFilter: body.SearchFilter,
		GroupSearchBase: body.GroupSearchBase, GroupSearchFilter: body.GroupSearchFilter,
		UniqueUserAttribute: body.UniqueUserAttribute, BindDN: body.BindDN, BindPass: body.BindPass,
		CaCert: body.CaCert, ClientCertificate: body.ClientCertificate, ClientKeyCertificate: body.ClientKeyCertificate,
	})
	if err != nil {
		return nil, err
	}
	metadata := map[string]any{
		"ldapConfigId": result.Config.ID(), "organizationName": result.OrganizationName,
		"bindPassUpdated":          body.BindPass != nil,
		"caCertUpdated":            body.CaCert != nil,
		"clientCertificateUpdated": body.ClientCertificate != nil || body.ClientKeyCertificate != nil,
		"ssoEnforcementDisabled":   result.SsoEnforcementDisabled,
	}
	if body.IsActive != nil {
		metadata["isActive"] = *body.IsActive
	}
	if body.URL != nil {
		metadata["url"] = urlForAudit(*body.URL)
	}
	for name, value := range map[string]*string{
		"bindDN": body.BindDN, "searchBase": body.SearchBase, "searchFilter": body.SearchFilter,
		"uniqueUserAttribute": body.UniqueUserAttribute, "groupSearchBase": body.GroupSearchBase,
		"groupSearchFilter": body.GroupSearchFilter,
	} {
		if value != nil {
			metadata[name] = *value
		}
	}
	h.audit.Record(ctx, actor, &auditlog.RecordInput{
		Event: auditlog.Event{Type: auditlog.EventTypeUpdateLdapConfig, Metadata: metadata},
	})
	h.telemetry.Record(ctx, eventSSOConfigured, map[string]any{"provider": "ldap", "action": "update", "orgId": actor.OrgID})
	return toSanitized(result.Config.Record()), nil
}

func (h *Handler) delete(ctx context.Context, _ *route.Empty) (*sanitizedConfig, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	result, err := h.svc.DeleteConfig(ctx, actor)
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &auditlog.RecordInput{
		Event: auditlog.Event{Type: auditlog.EventTypeDeleteLdapConfig, Metadata: map[string]any{
			"ldapConfigId": result.Config.ID(), "organizationName": result.OrganizationName,
		}},
	})
	return toSanitized(result.Config.Record()), nil
}

func (h *Handler) listGroupMaps(ctx context.Context, req *listGroupMapsReq) (*[]groupMapView, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	views, err := h.svc.ListGroupMaps(ctx, actor, uuid.MustParse(req.ConfigID))
	if err != nil {
		return nil, err
	}
	out := make([]groupMapView, 0, len(views))
	for _, view := range views {
		out = append(out, groupMapView{
			ID: view.ID, LdapConfigID: view.LdapConfigID, LdapGroupCN: view.LdapGroupCN,
			Group: groupWire{ID: view.Group.ID, Name: view.Group.Name, Slug: view.Group.Slug},
		})
	}
	return &out, nil
}

func groupMapMetadata(result *service.GroupMapResult) map[string]any {
	return map[string]any{
		"ldapConfigId": result.GroupMap.LdapConfigID, "organizationName": result.OrganizationName,
		"ldapGroupMapId": result.GroupMap.ID, "ldapGroupCN": result.GroupMap.LdapGroupCN, "groupSlug": result.GroupSlug,
	}
}

func (h *Handler) createGroupMap(ctx context.Context, req *createGroupMapReq) (*groupMapRow, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	err = trimmed(
		textField{"ldapGroupCN", req.Body.LdapGroupCN, 1, maxText},
		textField{"groupSlug", req.Body.GroupSlug, 1, maxText},
	)
	if err != nil {
		return nil, err
	}
	result, err := h.svc.CreateGroupMap(ctx, actor, &service.CreateGroupMapInput{
		LdapConfigID: uuid.MustParse(req.ConfigID), LdapGroupCN: *req.Body.LdapGroupCN, GroupSlug: *req.Body.GroupSlug,
	})
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &auditlog.RecordInput{
		Event: auditlog.Event{Type: auditlog.EventTypeCreateLdapGroupMap, Metadata: groupMapMetadata(result)},
	})
	return toGroupMapRow(result.GroupMap), nil
}

func (h *Handler) deleteGroupMap(ctx context.Context, req *deleteGroupMapReq) (*groupMapRow, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	result, err := h.svc.DeleteGroupMap(ctx, actor, uuid.MustParse(req.ConfigID), uuid.MustParse(req.GroupMapID))
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &auditlog.RecordInput{
		Event: auditlog.Event{Type: auditlog.EventTypeDeleteLdapGroupMap, Metadata: groupMapMetadata(result)},
	})
	return toGroupMapRow(result.GroupMap), nil
}

func (h *Handler) testConnection(ctx context.Context, req *testConnectionReq) (*bool, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	body := &req.Body
	err = trimmed(
		textField{"url", body.URL, 0, maxText},
		textField{"bindDN", body.BindDN, 0, maxCredential},
		textField{"bindPass", body.BindPass, 0, maxCredential},
		textField{"caCert", body.CaCert, 0, maxCertificate},
		textField{"clientCertificate", body.ClientCertificate, 0, maxCertificate},
		textField{"clientKeyCertificate", body.ClientKeyCertificate, 0, maxCertificate},
	)
	if err != nil {
		return nil, err
	}
	connected, err := h.svc.TestConnection(ctx, actor, &service.TestConnectionInput{Server: service.Server{
		URL: *body.URL, BindDN: *body.BindDN, BindPass: *body.BindPass, CaCert: *body.CaCert,
		ClientCertificate:    orDefault(body.ClientCertificate, ""),
		ClientKeyCertificate: orDefault(body.ClientKeyCertificate, ""),
	}})
	if err != nil {
		return nil, err
	}
	return &connected, nil
}
