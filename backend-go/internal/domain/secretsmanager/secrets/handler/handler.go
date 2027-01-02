// Package handler declares the v3 and v4 secret routes.
package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Secrets is the secrets service as the routes use it.
type Secrets interface {
	List(ctx context.Context, actor *auth.Identity, in *service.ListInput) (*service.ListSecretsResult, error)
	GetByName(ctx context.Context, actor *auth.Identity, in *service.GetInput) (*service.ProcessedSecret, error)
	Create(ctx context.Context, actor *auth.Identity, in *service.CreateInput) (*service.Created, error)
	Delete(ctx context.Context, actor *auth.Identity, in *service.DeleteInput) (*service.Deleted, error)
	Update(ctx context.Context, actor *auth.Identity, in *service.UpdateInput) (*service.Updated, error)
	CreateMany(ctx context.Context, actor *auth.Identity, in *service.CreateManyInput) ([]service.Created, error)
	UpdateMany(ctx context.Context, actor *auth.Identity, in *service.UpdateManyInput) ([]service.UpdatedMany, error)
	DeleteMany(ctx context.Context, actor *auth.Identity, in *service.DeleteManyInput) ([]service.Deleted, error)
	GetByID(ctx context.Context, actor *auth.Identity, secretID uuid.UUID, viewSecretValue bool) (*service.SecretByID, error)
}

// Projects resolves the deprecated workspaceId/workspaceSlug query of the v3 routes.
type Projects interface {
	ResolveProjectID(ctx context.Context, orgID uuid.UUID, workspaceID, workspaceSlug *string) (string, error)
}

// Recorder writes the audit log of a request after its work is done.
type Recorder interface {
	Audit(ctx context.Context, actor *auth.Identity, projectID string, kind audit.EventType, metadata map[string]any)
}

type Handler struct {
	secrets  Secrets
	projects Projects
	recorder Recorder
	batchMax *int
}

// New builds the handler; batchMax is MAX_SECRETS_PER_BATCH_REQUEST, nil for no limit.
func New(secrets Secrets, projects Projects, recorder Recorder, batchMax *int) *Handler {
	return &Handler{secrets: secrets, projects: projects, recorder: recorder, batchMax: batchMax}
}

var (
	allModes      = route.Auth(auth.AuthModeJWT, auth.AuthModeServiceToken, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	legacyModes   = route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey, auth.AuthModeServiceToken, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	noTokenModes  = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	userOnlyModes = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
)

// RegisterV4 mounts the routes under /api/v4/secrets.
func (h *Handler) RegisterV4(r *route.Router) {
	route.Register(r, route.Route[listV4Req, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listSecretsV4", Tags: []string{"Secrets"},
		Summary: "List secrets", RateLimit: route.SecretsLimit, Auth: allModes, Handler: h.listV4,
	})
	route.Register(r, route.Route[getV4Req, secretRes]{
		Method: http.MethodGet, Path: "/{secretName}", OperationID: "getSecretByNameV4", Tags: []string{"Secrets"},
		Summary: "Get secret by name", RateLimit: route.SecretsLimit, Auth: allModes, Handler: h.getV4,
	})
	h.registerCreateV4(r)
	h.registerGetByID(r, "/id/{secretId}", "getSecretByIdV4", false)
	h.registerCreateManyV4(r)
	h.registerUpdateManyV4(r)
	h.registerDeleteManyV4(r)
	h.registerUpdateV4(r)
	h.registerDeleteV4(r)
	h.registerUnportedV4(r)
}

// RegisterV3 mounts the deprecated routes under /api/v3/secrets.
func (h *Handler) RegisterV3(r *route.Router) {
	route.Register(r, route.Route[listV3Req, listRes]{
		Method: http.MethodGet, Path: "/raw", Tags: []string{"Secrets"},
		RateLimit: route.SecretsLimit, Auth: legacyModes, Handler: h.listV3,
	})
	route.Register(r, route.Route[getV3Req, secretRes]{
		Method: http.MethodGet, Path: "/raw/{secretName}", Tags: []string{"Secrets"},
		RateLimit: route.SecretsLimit, Auth: legacyModes, Handler: h.getV3,
	})
	h.registerCreateV3(r)
	h.registerGetByID(r, "/raw/id/{secretId}", "", true)
	h.registerCreateManyV3(r)
	h.registerUpdateManyV3(r)
	h.registerDeleteManyV3(r)
	h.registerUpdateV3(r)
	h.registerDeleteV3(r)
	h.registerUnportedV3(r)
}

type listV4Req struct {
	ProjectID                string `query:"projectId" validate:"required"`
	Environment              string `query:"environment" validate:"required"`
	SecretPath               string `query:"secretPath" default:"/"`
	ViewSecretValue          bool   `query:"viewSecretValue" default:"true"`
	ExpandSecretReferences   bool   `query:"expandSecretReferences" default:"true"`
	Recursive                bool   `query:"recursive" default:"false"`
	IncludePersonalOverrides bool   `query:"includePersonalOverrides" default:"false"`
	IncludeImports           bool   `query:"includeImports" default:"true"`
	TagSlugs                 string `query:"tagSlugs"`
	MetadataFilter           string `query:"metadataFilter"`
}

type listV3Req struct {
	WorkspaceID            *string `query:"workspaceId"`
	WorkspaceSlug          *string `query:"workspaceSlug"`
	Environment            string  `query:"environment"`
	SecretPath             string  `query:"secretPath" default:"/"`
	ViewSecretValue        bool    `query:"viewSecretValue" default:"true"`
	ExpandSecretReferences bool    `query:"expandSecretReferences" default:"false"`
	Recursive              bool    `query:"recursive" default:"false"`
	IncludeImports         bool    `query:"include_imports" default:"false"`
	TagSlugs               string  `query:"tagSlugs"`
	MetadataFilter         string  `query:"metadataFilter"`
}

type listRes struct {
	Secrets []SecretRaw     `json:"secrets"`
	Imports *[]SecretImport `json:"imports,omitempty"`
}

type getV4Req struct {
	SecretName             string `path:"secretName"`
	ProjectID              string `query:"projectId" validate:"required"`
	Environment            string `query:"environment" validate:"required"`
	SecretPath             string `query:"secretPath" default:"/"`
	Version                *int   `query:"version"`
	Type                   string `query:"type" default:"shared" enum:"shared,personal"`
	ViewSecretValue        bool   `query:"viewSecretValue" default:"true"`
	ExpandSecretReferences bool   `query:"expandSecretReferences" default:"true"`
	IncludeImports         bool   `query:"includeImports" default:"true"`
}

type getV3Req struct {
	SecretName             string  `path:"secretName"`
	WorkspaceID            *string `query:"workspaceId"`
	WorkspaceSlug          *string `query:"workspaceSlug"`
	Environment            string  `query:"environment"`
	SecretPath             string  `query:"secretPath" default:"/"`
	Version                *int    `query:"version"`
	Type                   string  `query:"type" default:"shared" enum:"shared,personal"`
	ViewSecretValue        bool    `query:"viewSecretValue" default:"true"`
	ExpandSecretReferences bool    `query:"expandSecretReferences" default:"false"`
	IncludeImports         bool    `query:"include_imports" default:"false"`
}

type secretRes struct {
	Secret SecretRaw `json:"secret"`
}

func (h *Handler) listV4(ctx context.Context, req *listV4Req) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	overrides := service.PersonalOverridesNeverInclude
	if req.IncludePersonalOverrides {
		overrides = service.PersonalOverridesPriority
	}
	return h.list(ctx, actor, &service.ListInput{
		ProjectID: req.ProjectID, Environment: req.Environment, SecretPath: cleanPath(req.SecretPath),
		Recursive: req.Recursive, ViewSecretValue: req.ViewSecretValue, ExpandSecretReferences: req.ExpandSecretReferences,
		IncludeImports: req.IncludeImports, PersonalOverrides: overrides,
		TagSlugs: parseTagSlugs(req.TagSlugs), MetadataFilter: parseMetadataFilter(req.MetadataFilter),
	})
}

func (h *Handler) listV3(ctx context.Context, req *listV3Req) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	projectID, err := h.projects.ResolveProjectID(ctx, actor.OrgID, req.WorkspaceID, req.WorkspaceSlug)
	if err != nil {
		return nil, err
	}
	if req.Environment == "" {
		return nil, errutil.BadRequest("Missing project id or environment")
	}
	return h.list(ctx, actor, &service.ListInput{
		ProjectID: projectID, Environment: req.Environment, SecretPath: cleanPath(req.SecretPath),
		Recursive: req.Recursive, ViewSecretValue: req.ViewSecretValue, ExpandSecretReferences: req.ExpandSecretReferences,
		IncludeImports: req.IncludeImports, PersonalOverrides: service.PersonalOverridesIncludeAll,
		TagSlugs: parseTagSlugs(req.TagSlugs), MetadataFilter: parseMetadataFilter(req.MetadataFilter),
	})
}

func (h *Handler) list(ctx context.Context, actor *auth.Identity, in *service.ListInput) (*listRes, error) {
	result, err := h.secrets.List(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	res := &listRes{Secrets: toSecretRaws(result.DirectSecrets, in.ProjectID)}
	if in.IncludeImports {
		imports := toImports(result, in.ProjectID)
		res.Imports = &imports
	} else {
		res.Imports = &[]SecretImport{}
	}
	h.recorder.Audit(ctx, actor, in.ProjectID, audit.EventTypeGetSecrets, map[string]any{
		"environment": in.Environment, "secretPath": in.SecretPath, "numberOfSecrets": len(res.Secrets),
	})
	return res, nil
}

func (h *Handler) getV4(ctx context.Context, req *getV4Req) (*secretRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	return h.get(ctx, actor, &service.GetInput{
		ProjectID: req.ProjectID, Environment: req.Environment, SecretPath: cleanPath(req.SecretPath), SecretName: req.SecretName,
		Type: req.Type, ViewSecretValue: req.ViewSecretValue, ExpandSecretReferences: req.ExpandSecretReferences,
		IncludeImports: req.IncludeImports,
	})
}

func (h *Handler) getV3(ctx context.Context, req *getV3Req) (*secretRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	projectID, err := h.projects.ResolveProjectID(ctx, actor.OrgID, req.WorkspaceID, req.WorkspaceSlug)
	if err != nil {
		return nil, err
	}
	if req.Environment == "" {
		return nil, errutil.BadRequest("Missing project id or environment")
	}
	return h.get(ctx, actor, &service.GetInput{
		ProjectID: projectID, Environment: req.Environment, SecretPath: cleanPath(req.SecretPath), SecretName: req.SecretName,
		Type: req.Type, ViewSecretValue: req.ViewSecretValue, ExpandSecretReferences: req.ExpandSecretReferences,
		IncludeImports: req.IncludeImports,
	})
}

func (h *Handler) get(ctx context.Context, actor *auth.Identity, in *service.GetInput) (*secretRes, error) {
	secret, err := h.secrets.GetByName(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	h.recorder.Audit(ctx, actor, in.ProjectID, audit.EventTypeGetSecret, map[string]any{
		"environment": in.Environment, "secretPath": in.SecretPath, "secretId": secret.Secret.ID.String(),
		"secretKey": in.SecretName, "secretVersion": secret.Secret.Version,
	})
	return &secretRes{Secret: toSecretRaw(secret, in.ProjectID)}, nil
}

// cleanPath mirrors removeTrailingSlash on the TS secretPath schemas.
func cleanPath(path string) string {
	if path == "/" {
		return path
	}
	return strings.TrimSuffix(path, "/")
}

func parseTagSlugs(raw string) []string {
	var slugs []string
	for _, part := range strings.Split(raw, ",") {
		if slug := strings.TrimSpace(part); slug != "" {
			slugs = append(slugs, slug)
		}
	}
	return slugs
}

// parseMetadataFilter reads "key=a,value=b|key=c,value=d"; pairs missing either half are dropped.
func parseMetadataFilter(raw string) []service.MetadataFilter {
	var filters []service.MetadataFilter
	for _, pair := range strings.Split(raw, "|") {
		var entry service.MetadataFilter
		for _, part := range strings.Split(pair, ",") {
			kv := strings.SplitN(part, "=", 2)
			if len(kv) != 2 {
				continue
			}
			switch strings.TrimSpace(strings.ToLower(kv[0])) {
			case "key":
				entry.Key = strings.TrimSpace(kv[1])
			case "value":
				entry.Value = strings.TrimSpace(kv[1])
			}
		}
		if entry.Key != "" && entry.Value != "" {
			filters = append(filters, entry)
		}
	}
	return filters
}
