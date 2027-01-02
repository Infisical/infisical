package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/models"
	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Audit interface {
	Record(ctx context.Context, actor *auth.Identity, input *auditlog.RecordInput)
}

type Handler struct {
	service *service.Service
	audit   Audit
}

func New(svc *service.Service, audit Audit) *Handler { return &Handler{service: svc, audit: audit} }

type Grant struct {
	ID              uuid.UUID `json:"id"`
	SourceProjectID string    `json:"sourceProjectId"`
	SourceFolderID  uuid.UUID `json:"sourceFolderId"`
	TargetProjectID string    `json:"targetProjectId"`
	CreatedAt       time.Time `json:"createdAt"`
	UpdatedAt       time.Time `json:"updatedAt"`
}

func toGrant(g *models.Grant) Grant {
	r := g.Record()
	return Grant{ID: r.ID, SourceProjectID: r.SourceProjectID, SourceFolderID: r.SourceFolderID, TargetProjectID: r.TargetProjectID,
		CreatedAt: r.CreatedAt.UTC().Truncate(time.Millisecond), UpdatedAt: r.UpdatedAt.UTC().Truncate(time.Millisecond)}
}

type grantResponse struct {
	Grant Grant `json:"grant"`
}

type createRequest struct {
	Body createBody
}

type createBody struct {
	SourceProjectID string `json:"sourceProjectId"`
	Environment     string `json:"environment"`
	SecretPath      string `json:"secretPath"`
	TargetProjectID string `json:"targetProjectId"`
	issues          []errutil.Issue
}

func (b *createBody) UnmarshalJSON(raw []byte) error {
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return err
	}
	*b = createBody{}
	fields, ok := value.(map[string]any)
	if !ok {
		b.issues = append(b.issues, errutil.Issue{Code: "invalid_type", Message: "Expected object, received " + jsonType(value), Path: []any{}})
		return nil
	}
	for _, field := range []struct {
		name string
		dest *string
	}{
		{"sourceProjectId", &b.SourceProjectID}, {"environment", &b.Environment},
		{"secretPath", &b.SecretPath}, {"targetProjectId", &b.TargetProjectID},
	} {
		v, present := fields[field.name]
		if str, ok := v.(string); ok {
			*field.dest = str
			continue
		}
		message := "Required"
		if present {
			message = "Expected string, received " + jsonType(v)
		}
		b.issues = append(b.issues, errutil.Issue{Code: "invalid_type", Message: message, Path: []any{field.name}})
	}
	return nil
}

func jsonType(value any) string {
	switch value.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case float64:
		return "number"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	default:
		return "string"
	}
}

func validateCreate(_ context.Context, req *createRequest) error {
	if len(req.Body.issues) > 0 {
		return &errutil.ValidationError{Issues: req.Body.issues}
	}
	return nil
}

type outgoingRequest struct {
	SourceProjectID *string `query:"sourceProjectId" validate:"required"`
}

type incomingRequest struct {
	TargetProjectID *string `query:"targetProjectId" validate:"required"`
}

type grantRequest struct {
	ID              string  `path:"grantId"`
	SourceProjectID *string `query:"sourceProjectId" validate:"required"`
	id              uuid.UUID
}

func validateGrantID(_ context.Context, req *grantRequest) error {
	id, err := uuid.Parse(req.ID)
	if err != nil || len(req.ID) != 36 {
		return &errutil.ValidationError{Issues: []errutil.Issue{{Code: "invalid_string", Message: "Invalid uuid", Path: []any{"grantId"}}}}
	}
	req.id = id
	return nil
}

type ListedGrant struct {
	Grant
	FolderName      string `json:"folderName"`
	SecretPath      string `json:"secretPath"`
	EnvironmentName string `json:"environmentName"`
	EnvironmentSlug string `json:"environmentSlug"`
	SecretCount     int    `json:"secretCount"`
}

func toListed(g *service.ListedGrant) ListedGrant {
	return ListedGrant{Grant: toGrant(g.Grant), FolderName: g.FolderName, SecretPath: g.Path,
		EnvironmentName: g.EnvironmentName, EnvironmentSlug: g.EnvironmentSlug, SecretCount: g.SecretCount}
}

type outgoingGrant struct {
	ListedGrant
	TargetProjectName string `json:"targetProjectName"`
}

type incomingGrant struct {
	ListedGrant
	SourceProjectName string `json:"sourceProjectName"`
	SourceProjectSlug string `json:"sourceProjectSlug"`
}

type outgoingResponse struct {
	Grants []outgoingGrant `json:"grants"`
}
type incomingResponse struct {
	Grants []incomingGrant `json:"grants"`
}
type usageResponse struct {
	ImportCount    int `json:"importCount"`
	ReferenceCount int `json:"referenceCount"`
}

func (h *Handler) Register(r *route.Router) {
	const path = "/api/v1/project-folder-grants"
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	route.Register(r, route.Route[outgoingRequest, outgoingResponse]{
		Method: http.MethodGet, Path: path, OperationID: "listProjectFolderGrants", RateLimit: route.ReadLimit, Auth: read, Handler: h.outgoing,
	})
	route.Register(r, route.Route[incomingRequest, incomingResponse]{
		Method: http.MethodGet, Path: path + "/received", OperationID: "listReceivedProjectFolderGrants", RateLimit: route.ReadLimit, Auth: read, Handler: h.incoming,
	})
	route.Register(r, route.Route[createRequest, grantResponse]{
		Method: http.MethodPost, Path: path, OperationID: "createProjectFolderGrant", RateLimit: route.WriteLimit, Auth: write,
		Validate: validateCreate, Handler: h.create,
	})
	route.Register(r, route.Route[grantRequest, usageResponse]{
		Method: http.MethodGet, Path: path + "/{grantId}/usage", OperationID: "getProjectFolderGrantUsage", RateLimit: route.ReadLimit, Auth: read,
		Validate: validateGrantID, Handler: h.usage,
	})
	route.Register(r, route.Route[grantRequest, grantResponse]{
		Method: http.MethodDelete, Path: path + "/{grantId}", OperationID: "deleteProjectFolderGrant", RateLimit: route.WriteLimit, Auth: write,
		Validate: validateGrantID, Handler: h.delete,
	})
}

func (h *Handler) create(ctx context.Context, req *createRequest) (*grantResponse, error) {
	actor, err := actorForProject(ctx, req.Body.SourceProjectID)
	if err != nil {
		return nil, err
	}
	scope := service.Scope{Environment: req.Body.Environment, Path: req.Body.SecretPath}
	g, err := h.service.Create(ctx, actor, service.CreateInput{
		Scope: scope, SourceProjectID: req.Body.SourceProjectID, TargetProjectID: req.Body.TargetProjectID,
	})
	if err != nil {
		return nil, err
	}
	res := toGrant(g)
	h.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: res.SourceProjectID, Event: auditlog.Event{
		Type: auditlog.EventTypeCreateProjectFolderGrant, Metadata: auditlog.CreateProjectFolderGrantEventMetadata{
			GrantID: res.ID.String(), SourceProjectID: res.SourceProjectID, TargetProjectID: res.TargetProjectID,
			Environment: scope.Environment, SecretPath: scope.Path,
		},
	}})
	return &grantResponse{Grant: res}, nil
}

func (h *Handler) delete(ctx context.Context, req *grantRequest) (*grantResponse, error) {
	actor, err := actorForProject(ctx, *req.SourceProjectID)
	if err != nil {
		return nil, err
	}
	g, scope, err := h.service.Delete(ctx, actor, *req.SourceProjectID, req.id)
	if err != nil {
		return nil, err
	}
	res := toGrant(g)
	h.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: res.SourceProjectID, Event: auditlog.Event{
		Type: auditlog.EventTypeDeleteProjectFolderGrant, Metadata: auditlog.DeleteProjectFolderGrantEventMetadata{
			GrantID: res.ID.String(), SourceProjectID: res.SourceProjectID, TargetProjectID: res.TargetProjectID,
			Environment: scope.Environment, SecretPath: scope.Path,
		},
	}})
	return &grantResponse{Grant: res}, nil
}

func (h *Handler) outgoing(ctx context.Context, req *outgoingRequest) (*outgoingResponse, error) {
	actor, err := actorForProject(ctx, *req.SourceProjectID)
	if err != nil {
		return nil, err
	}
	grants, err := h.service.ListOutgoing(ctx, actor, *req.SourceProjectID)
	if err != nil {
		return nil, err
	}
	result := make([]outgoingGrant, 0, len(grants))
	for _, g := range grants {
		result = append(result, outgoingGrant{ListedGrant: toListed(&g), TargetProjectName: g.OtherProjectName})
	}
	return &outgoingResponse{Grants: result}, nil
}

func (h *Handler) incoming(ctx context.Context, req *incomingRequest) (*incomingResponse, error) {
	actor, err := actorForProject(ctx, *req.TargetProjectID)
	if err != nil {
		return nil, err
	}
	grants, err := h.service.ListIncoming(ctx, actor, *req.TargetProjectID)
	if err != nil {
		return nil, err
	}
	result := make([]incomingGrant, 0, len(grants))
	for _, g := range grants {
		result = append(result, incomingGrant{ListedGrant: toListed(&g), SourceProjectName: g.OtherProjectName, SourceProjectSlug: g.OtherProjectSlug})
	}
	return &incomingResponse{Grants: result}, nil
}

func (h *Handler) usage(ctx context.Context, req *grantRequest) (*usageResponse, error) {
	actor, err := actorForProject(ctx, *req.SourceProjectID)
	if err != nil {
		return nil, err
	}
	usage, err := h.service.Usage(ctx, actor, *req.SourceProjectID, req.id)
	if err != nil {
		return nil, err
	}
	return &usageResponse{ImportCount: usage.ImportCount, ReferenceCount: usage.ReferenceCount}, nil
}

func actorForProject(ctx context.Context, projectID string) (*auth.Identity, error) {
	if rc := chi.RouteContext(ctx); rc != nil {
		rc.URLParams.Add("projectId", projectID)
	}
	return auth.IdentityFromContext(ctx)
}
