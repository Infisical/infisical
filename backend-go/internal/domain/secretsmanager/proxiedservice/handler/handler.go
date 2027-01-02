// Package handler serves /api/v1/proxied-services (proxied-service-router.ts).
package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/models"
	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AuditLog records the audit event of a route.
type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
}

func New(svc *service.Service, auditLog AuditLog) *Handler {
	return &Handler{svc: svc, audit: auditLog}
}

var (
	tags      = []string{"Proxied Services"}
	authModes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

type credentialRes struct {
	ID                   string    `json:"id"`
	ServiceID            string    `json:"serviceId"`
	SecretKey            *string   `json:"secretKey"`
	Role                 string    `json:"role"`
	HeaderName           *string   `json:"headerName"`
	HeaderPrefix         *string   `json:"headerPrefix"`
	HeaderPurpose        *string   `json:"headerPurpose"`
	PlaceholderKey       *string   `json:"placeholderKey"`
	PlaceholderValue     *string   `json:"placeholderValue"`
	SubstitutionSurfaces *[]string `json:"substitutionSurfaces"`
	DynamicSecretName    *string   `json:"dynamicSecretName"`
	DynamicSecretField   *string   `json:"dynamicSecretField"`
	CallerCanLease       *bool     `json:"callerCanLease,omitempty"`
}

type serviceBaseRes struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	HostPattern string     `json:"hostPattern"`
	IsEnabled   bool       `json:"isEnabled"`
	FolderID    string     `json:"folderId"`
	CreatedAt   time.Time  `json:"createdAt"`
	UpdatedAt   time.Time  `json:"updatedAt"`
	LastUsedAt  *time.Time `json:"lastUsedAt"`
}

type serviceWithCredentialsRes struct {
	serviceBaseRes
	Credentials []credentialRes `json:"credentials"`
}

type serviceViewRes struct {
	serviceBaseRes
	Credentials []credentialRes `json:"credentials"`
	CanProxy    bool            `json:"canProxy"`
}

func nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func toCredentialRes(c models.Credential, callerCanLease *bool) credentialRes {
	res := credentialRes{
		ID: c.ID, ServiceID: c.ServiceID, SecretKey: nullable(c.SecretKey), Role: string(c.Role),
		HeaderName: nullable(c.HeaderName), HeaderPrefix: c.HeaderPrefix, HeaderPurpose: nullable(string(c.HeaderPurpose)),
		PlaceholderKey: nullable(c.PlaceholderKey), PlaceholderValue: nullable(c.PlaceholderValue),
		DynamicSecretName: nullable(c.DynamicSecretName), DynamicSecretField: nullable(c.DynamicSecretField),
		CallerCanLease: callerCanLease,
	}
	if c.SubstitutionSurfaces != nil {
		surfaces := make([]string, len(c.SubstitutionSurfaces))
		for i, surface := range c.SubstitutionSurfaces {
			surfaces[i] = string(surface)
		}
		res.SubstitutionSurfaces = &surfaces
	}
	return res
}

func toBaseRes(s *models.Service) serviceBaseRes {
	return serviceBaseRes{
		ID: s.ID(), Name: s.Name(), HostPattern: s.HostPattern(), IsEnabled: s.IsEnabled(), FolderID: s.FolderID(),
		CreatedAt: s.CreatedAt(), UpdatedAt: s.UpdatedAt(), LastUsedAt: s.LastUsedAt(),
	}
}

func toViewRes(v *service.View) serviceViewRes {
	res := serviceViewRes{serviceBaseRes: toBaseRes(v.Service), CanProxy: v.CanProxy, Credentials: make([]credentialRes, len(v.Credentials))}
	for i, c := range v.Credentials {
		res.Credentials[i] = toCredentialRes(c.Credential, c.CallerCanLease)
	}
	return res
}

type credentialBody struct {
	SecretKey            *string   `json:"secretKey" doc:"The key of the static secret, in the service's folder, whose value is brokered."`
	DynamicSecretName    *string   `json:"dynamicSecretName" doc:"The name of the dynamic secret, in the service's folder, whose lease output is brokered."`
	DynamicSecretField   *string   `json:"dynamicSecretField" doc:"The lease output field of the dynamic secret to broker."`
	Role                 string    `json:"role" enum:"header-rewrite,credential-substitution" doc:"How the proxy applies the credential."`
	HeaderName           *string   `json:"headerName" doc:"The header the proxy sets to the secret value."`
	HeaderPrefix         *string   `json:"headerPrefix" doc:"A prefix put before the secret value in the header, such as Bearer."`
	HeaderPurpose        *string   `json:"headerPurpose" enum:"username,password" doc:"Marks the credential as one half of a basic auth header."`
	PlaceholderKey       *string   `json:"placeholderKey" doc:"The environment variable that carries the placeholder."`
	PlaceholderValue     *string   `json:"placeholderValue" doc:"The placeholder the proxy replaces with the secret value."`
	SubstitutionSurfaces *[]string `json:"substitutionSurfaces" enum:"header,path,query,body" doc:"The parts of the request where the placeholder is replaced."`
}

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

// slugIssues applies slugSchema({ field: "name" }) and trims the value in place.
func slugIssues(name *string, path ...any) []errutil.Issue {
	if name == nil {
		return []errutil.Issue{errutil.Required("string", path...)}
	}
	*name = strings.TrimSpace(*name)
	var issues []errutil.Issue
	if *name == "" {
		issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, "name field must be at least 1 lowercase character", path...))
	}
	if utf8.RuneCountInString(*name) > 64 {
		issues = append(issues, errutil.TooBig(errutil.SizeString, 64, "name field must be at most 64 lowercase characters", path...))
	}
	if *name != "" && !slugPattern.MatchString(*name) {
		issues = append(issues, errutil.Custom("name field can only contain lowercase letters, numbers, and hyphens", path...))
	}
	return issues
}

// hostPatternIssues applies hostPatternSchema and trims the value in place.
func hostPatternIssues(pattern *string) []errutil.Issue {
	if pattern == nil {
		return []errutil.Issue{errutil.Required("string", "hostPattern")}
	}
	*pattern = strings.TrimSpace(*pattern)
	if *pattern == "" {
		return []errutil.Issue{errutil.TooSmall(errutil.SizeString, 1, "Host pattern is required", "hostPattern")}
	}
	if utf8.RuneCountInString(*pattern) > 255 {
		return []errutil.Issue{errutil.TooBig(errutil.SizeString, 255, "", "hostPattern")}
	}
	var issues []errutil.Issue
	for _, message := range models.HostPatternIssues(*pattern) {
		issues = append(issues, errutil.Custom(message, "hostPattern"))
	}
	return issues
}

// text trims an optional string of a credential and checks its length; an absent one is "".
func text(value *string, allowEmpty bool, issues *[]errutil.Issue, path ...any) string {
	if value == nil {
		return ""
	}
	trimmed := strings.TrimSpace(*value)
	if trimmed == "" && !allowEmpty {
		*issues = append(*issues, errutil.TooSmall(errutil.SizeString, 1, "", path...))
	}
	if utf8.RuneCountInString(trimmed) > 255 {
		*issues = append(*issues, errutil.TooBig(errutil.SizeString, 255, "", path...))
	}
	return trimmed
}

// credentialsFromBody applies CredentialsArraySchema: the shape of each credential first, and
// the rules between their fields only once every shape is right, as Zod runs its refinements.
func credentialsFromBody(body []credentialBody) ([]models.Credential, []errutil.Issue) {
	if len(body) == 0 {
		return nil, []errutil.Issue{errutil.TooSmall(errutil.SizeArray, 1, "At least one credential is required", "credentials")}
	}
	var issues []errutil.Issue
	credentials := make([]models.Credential, len(body))
	for i, b := range body {
		at := func(field string) []any { return []any{"credentials", i, field} }
		c := models.Credential{
			SecretKey:          text(b.SecretKey, false, &issues, at("secretKey")...),
			DynamicSecretName:  text(b.DynamicSecretName, false, &issues, at("dynamicSecretName")...),
			DynamicSecretField: text(b.DynamicSecretField, false, &issues, at("dynamicSecretField")...),
			HeaderName:         text(b.HeaderName, false, &issues, at("headerName")...),
			PlaceholderKey:     text(b.PlaceholderKey, false, &issues, at("placeholderKey")...),
			PlaceholderValue:   text(b.PlaceholderValue, false, &issues, at("placeholderValue")...),
		}
		if b.HeaderPrefix != nil {
			prefix := text(b.HeaderPrefix, true, &issues, at("headerPrefix")...)
			c.HeaderPrefix = &prefix
		}
		switch role := models.CredentialRole(b.Role); role {
		case models.RoleHeaderRewrite, models.RoleCredentialSubstitution:
			c.Role = role
		default:
			issues = append(issues, errutil.InvalidEnum([]string{"header-rewrite", "credential-substitution"}, b.Role, at("role")...))
		}
		if b.HeaderPurpose != nil {
			switch purpose := models.HeaderPurpose(*b.HeaderPurpose); purpose {
			case models.HeaderPurposeUsername, models.HeaderPurposePassword:
				c.HeaderPurpose = purpose
			default:
				issues = append(issues, errutil.InvalidEnum([]string{"username", "password"}, *b.HeaderPurpose, at("headerPurpose")...))
			}
		}
		if b.SubstitutionSurfaces != nil {
			if len(*b.SubstitutionSurfaces) == 0 {
				issues = append(issues, errutil.TooSmall(errutil.SizeArray, 1, "", at("substitutionSurfaces")...))
			}
			c.SubstitutionSurfaces = []models.SubstitutionSurface{}
			for j, raw := range *b.SubstitutionSurfaces {
				switch surface := models.SubstitutionSurface(raw); surface {
				case models.SurfaceHeader, models.SurfacePath, models.SurfaceQuery, models.SurfaceBody:
					c.SubstitutionSurfaces = append(c.SubstitutionSurfaces, surface)
				default:
					issues = append(issues, errutil.InvalidEnum([]string{"header", "path", "query", "body"}, raw, append(at("substitutionSurfaces"), j)...))
				}
			}
		}
		credentials[i] = c
	}
	if len(issues) > 0 {
		return nil, issues
	}
	for _, issue := range models.CredentialIssues(credentials) {
		issues = append(issues, errutil.Custom(issue.Message, append([]any{"credentials"}, issue.Path...)...))
	}
	return credentials, issues
}

func invalid(issues []errutil.Issue) error {
	if len(issues) == 0 {
		return nil
	}
	return &errutil.ValidationError{Issues: issues}
}

type createReq struct {
	Body struct {
		ProjectID   *string           `json:"projectId" doc:"The ID of the project to create the proxied service in."`
		Environment *string           `json:"environment" doc:"The slug of the environment to create the proxied service in."`
		SecretPath  *string           `json:"secretPath" doc:"The secret path of the folder to create the proxied service in."`
		Name        *string           `json:"name" doc:"The name of the proxied service."`
		HostPattern *string           `json:"hostPattern" doc:"The comma-separated hosts the service brokers."`
		IsEnabled   *bool             `json:"isEnabled" doc:"Whether the proxied service is enabled."`
		Credentials *[]credentialBody `json:"credentials" doc:"The credentials the proxy applies to requests for the service."`
	}
}

type serviceRes struct {
	Service serviceWithCredentialsRes `json:"service"`
}

type folderQueryReq struct {
	ProjectID   string `query:"projectId" validate:"required" doc:"The ID of the project the folder is in."`
	Environment string `query:"environment" validate:"required" doc:"The slug of the environment the folder is in."`
	SecretPath  string `query:"secretPath" default:"/" doc:"The secret path of the folder."`
}

type listRes struct {
	ProjectSlug string           `json:"projectSlug"`
	Services    []serviceViewRes `json:"services"`
}

type serviceIDReq struct {
	ServiceID string `path:"serviceId" validate:"uuid" doc:"The ID of the proxied service."`
}

type viewRes struct {
	Service serviceViewRes `json:"service"`
}

type getByNameReq struct {
	Name        string `path:"name" doc:"The name of the proxied service."`
	ProjectID   string `query:"projectId" validate:"required" doc:"The ID of the project the proxied service is in."`
	Environment string `query:"environment" validate:"required" doc:"The slug of the environment the proxied service is in."`
	SecretPath  string `query:"secretPath" default:"/" doc:"The secret path of the folder the proxied service is in."`
}

type updateReq struct {
	ServiceID string `path:"serviceId" validate:"uuid" doc:"The ID of the proxied service to update."`
	Body      struct {
		Name        *string           `json:"name" doc:"The new name of the proxied service."`
		HostPattern *string           `json:"hostPattern" doc:"The new comma-separated hosts the service brokers."`
		IsEnabled   *bool             `json:"isEnabled" doc:"Whether the proxied service is enabled."`
		Credentials *[]credentialBody `json:"credentials" doc:"The credentials that replace the current ones."`
	}
}

type successRes struct {
	Success bool `json:"success"`
}

type deletedRes struct {
	Service serviceBaseRes `json:"service"`
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[createReq, serviceRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createProxiedService", Tags: tags, Deprecated: true,
		RateLimit: route.WriteLimit, Auth: authModes,
		Validate: func(_ context.Context, req *createReq) error {
			var issues []errutil.Issue
			if req.Body.ProjectID == nil {
				issues = append(issues, errutil.Required("string", "projectId"))
			}
			if req.Body.Environment == nil {
				issues = append(issues, errutil.Required("string", "environment"))
			}
			issues = append(issues, slugIssues(req.Body.Name, "name")...)
			issues = append(issues, hostPatternIssues(req.Body.HostPattern)...)
			if req.Body.Credentials == nil {
				return invalid(append(issues, errutil.Required("array", "credentials")))
			}
			_, credentialIssues := credentialsFromBody(*req.Body.Credentials)
			return invalid(append(issues, credentialIssues...))
		},
		Handler: func(ctx context.Context, _ *createReq) (*serviceRes, error) {
			return nil, h.svc.Create(ctx)
		},
	})
	route.Register(r, route.Route[folderQueryReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listProxiedServices", Tags: tags,
		Description: "List proxied services in a folder. Returns the services the caller can read or proxy through; the canProxy field indicates whether the caller can route traffic through each service.",
		RateLimit:   route.ReadLimit, Auth: authModes,
		Handler: h.list,
	})
	route.Register(r, route.Route[getByNameReq, viewRes]{
		Method: http.MethodGet, Path: "/slug/{name}", OperationID: "getProxiedServiceByName", Tags: tags,
		Description: "Get a proxied service by name", RateLimit: route.ReadLimit, Auth: authModes,
		Validate: func(_ context.Context, req *getByNameReq) error { return invalid(slugIssues(&req.Name, "name")) },
		Handler:  h.getByName,
	})
	route.Register(r, route.Route[serviceIDReq, viewRes]{
		Method: http.MethodGet, Path: "/{serviceId}", OperationID: "getProxiedServiceById", Tags: tags,
		Description: "Get a proxied service by ID", RateLimit: route.ReadLimit, Auth: authModes,
		Handler: h.getByID,
	})
	route.Register(r, route.Route[updateReq, serviceRes]{
		Method: http.MethodPatch, Path: "/{serviceId}", OperationID: "updateProxiedService", Tags: tags,
		Description: "Update a proxied service", RateLimit: route.WriteLimit, Auth: authModes,
		Handler: h.update,
	})
	route.Register(r, route.Route[serviceIDReq, successRes]{
		Method: http.MethodPost, Path: "/{serviceId}/report-usage", OperationID: "reportProxiedServiceUsage", Tags: tags,
		Description: "Report that the agent proxy brokered a request for this service", Hidden: true,
		RateLimit: route.WriteLimit, Auth: authModes,
		Handler: h.reportUsage,
	})
	route.Register(r, route.Route[serviceIDReq, deletedRes]{
		Method: http.MethodDelete, Path: "/{serviceId}", OperationID: "deleteProxiedService", Tags: tags,
		Description: "Delete a proxied service", RateLimit: route.WriteLimit, Auth: authModes,
		Handler: h.delete,
	})
}

func (h *Handler) list(ctx context.Context, req *folderQueryReq) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	result, err := h.svc.List(ctx, actor, service.ListInput{
		ProjectID: strings.TrimSpace(req.ProjectID), Environment: strings.TrimSpace(req.Environment), SecretPath: strings.TrimSpace(req.SecretPath),
	})
	if err != nil {
		return nil, err
	}
	res := &listRes{ProjectSlug: result.ProjectSlug, Services: make([]serviceViewRes, len(result.Services))}
	for i := range result.Services {
		res.Services[i] = toViewRes(&result.Services[i])
	}
	return res, nil
}

func (h *Handler) getByID(ctx context.Context, req *serviceIDReq) (*viewRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	view, err := h.svc.GetByID(ctx, actor, req.ServiceID)
	if err != nil {
		return nil, err
	}
	return &viewRes{Service: toViewRes(view)}, nil
}

func (h *Handler) getByName(ctx context.Context, req *getByNameReq) (*viewRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	view, err := h.svc.GetByName(ctx, actor, service.GetByNameInput{
		ProjectID: strings.TrimSpace(req.ProjectID), Environment: strings.TrimSpace(req.Environment),
		SecretPath: strings.TrimSpace(req.SecretPath), Name: req.Name,
	})
	if err != nil {
		return nil, err
	}
	return &viewRes{Service: toViewRes(view)}, nil
}

func (h *Handler) update(ctx context.Context, req *updateReq) (*serviceRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	in := service.UpdateInput{Name: req.Body.Name, HostPattern: req.Body.HostPattern, IsEnabled: req.Body.IsEnabled}
	// The keys the request carried, in the order of the TS body schema.
	updatedFields := []string{}
	var issues []errutil.Issue
	if in.Name != nil {
		updatedFields = append(updatedFields, "name")
		issues = append(issues, slugIssues(in.Name, "name")...)
	}
	if in.HostPattern != nil {
		updatedFields = append(updatedFields, "hostPattern")
		issues = append(issues, hostPatternIssues(in.HostPattern)...)
	}
	if in.IsEnabled != nil {
		updatedFields = append(updatedFields, "isEnabled")
	}
	if req.Body.Credentials != nil {
		updatedFields = append(updatedFields, "credentials")
		credentials, credentialIssues := credentialsFromBody(*req.Body.Credentials)
		in.Credentials, in.ReplaceCredentials = credentials, true
		issues = append(issues, credentialIssues...)
	}
	if err := invalid(issues); err != nil {
		return nil, err
	}

	updated, err := h.svc.Update(ctx, actor, req.ServiceID, in)
	if err != nil {
		return nil, err
	}
	secretKeys, dynamicSecretNames := models.SecretKeys(updated.Credentials), models.DynamicSecretNames(updated.Credentials)
	if secretKeys == nil {
		secretKeys = []string{}
	}
	if dynamicSecretNames == nil {
		dynamicSecretNames = []string{}
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: updated.ProjectID, Event: audit.Event{
		Type: audit.EventTypeUpdateProxiedService,
		Metadata: audit.UpdateProxiedServiceEventMetadata{
			ProxiedServiceID: updated.Service.ID(), Name: updated.Service.Name(), HostPattern: updated.Service.HostPattern(),
			UpdatedFields: updatedFields, SecretKeys: secretKeys, DynamicSecretNames: dynamicSecretNames,
			Environment: updated.Environment, SecretPath: updated.SecretPath,
		},
	}})
	res := &serviceRes{Service: serviceWithCredentialsRes{serviceBaseRes: toBaseRes(updated.Service), Credentials: make([]credentialRes, len(updated.Credentials))}}
	for i, c := range updated.Credentials {
		res.Service.Credentials[i] = toCredentialRes(c, nil)
	}
	return res, nil
}

func (h *Handler) reportUsage(ctx context.Context, req *serviceIDReq) (*successRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if err := h.svc.ReportUsage(ctx, actor, req.ServiceID); err != nil {
		return nil, err
	}
	return &successRes{Success: true}, nil
}

func (h *Handler) delete(ctx context.Context, req *serviceIDReq) (*deletedRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	deleted, err := h.svc.Delete(ctx, actor, req.ServiceID)
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: deleted.ProjectID, Event: audit.Event{
		Type: audit.EventTypeDeleteProxiedService,
		Metadata: audit.DeleteProxiedServiceEventMetadata{
			ProxiedServiceID: deleted.Service.ID(), Name: deleted.Service.Name(),
			Environment: deleted.Environment, SecretPath: deleted.SecretPath,
		},
	}})
	return &deletedRes{Service: toBaseRes(deleted.Service)}, nil
}
