// Package handler declares the project read routes mounted at /api/v1/projects.
// Spec: backend/src/domains/platform/project-management/ce/router/project-router.ts.
package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	svc   *service.Service
	audit Audit
}

func New(svc *service.Service, audit Audit) *Handler { return &Handler{svc: svc, audit: audit} }

// project is SanitizedProjectSchema.
type project struct {
	ID                                          string     `json:"id"`
	Name                                        string     `json:"name"`
	Description                                 *string    `json:"description"`
	Type                                        string     `json:"type"`
	DefaultProduct                              *string    `json:"defaultProduct"`
	Slug                                        string     `json:"slug"`
	AutoCapitalization                          *bool      `json:"autoCapitalization"`
	OrgID                                       uuid.UUID  `json:"orgId"`
	CreatedAt                                   time.Time  `json:"createdAt"`
	UpdatedAt                                   time.Time  `json:"updatedAt"`
	Version                                     int        `json:"version"`
	UpgradeStatus                               *string    `json:"upgradeStatus"`
	PitVersionLimit                             int        `json:"pitVersionLimit"`
	KmsCertificateKeyID                         *uuid.UUID `json:"kmsCertificateKeyId"`
	KmsSecretManagerKeyID                       *uuid.UUID `json:"kmsSecretManagerKeyId"`
	AuditLogsRetentionDays                      *int       `json:"auditLogsRetentionDays"`
	HasDeleteProtection                         *bool      `json:"hasDeleteProtection"`
	SecretSharing                               bool       `json:"secretSharing"`
	ShowSnapshotsLegacy                         bool       `json:"showSnapshotsLegacy"`
	SecretDetectionIgnoreValues                 []string   `json:"secretDetectionIgnoreValues"`
	EnforceEncryptedSecretManagerSecretMetadata *bool      `json:"enforceEncryptedSecretManagerSecretMetadata"`
	SecretBlindIndexEnabled                     bool       `json:"secretBlindIndexEnabled"`
	IsLegacyAdditionalPrivilegesEnabled         bool       `json:"isLegacyAdditionalPrivilegesEnabled"`
	DefaultMembershipRole                       string     `json:"defaultMembershipRole"`
}

func toProject(p *models.Project) project {
	rec := p.Record()
	return project{
		ID: rec.ID, Name: rec.Name, Description: rec.Description, Type: string(rec.Type), DefaultProduct: rec.DefaultProduct,
		Slug: rec.Slug, AutoCapitalization: rec.AutoCapitalization, OrgID: rec.OrgID, CreatedAt: rec.CreatedAt,
		UpdatedAt: rec.UpdatedAt, Version: rec.Version, UpgradeStatus: rec.UpgradeStatus, PitVersionLimit: rec.PitVersionLimit,
		KmsCertificateKeyID: rec.KmsCertificateKeyID, KmsSecretManagerKeyID: rec.KmsSecretManagerKeyID,
		AuditLogsRetentionDays: rec.AuditLogsRetentionDays, HasDeleteProtection: rec.HasDeleteProtection,
		SecretSharing: rec.SecretSharing, ShowSnapshotsLegacy: rec.ShowSnapshotsLegacy,
		SecretDetectionIgnoreValues:                 rec.SecretDetectionIgnoreValues,
		EnforceEncryptedSecretManagerSecretMetadata: rec.EnforceEncryptedSecretManagerSecretMetadata,
		SecretBlindIndexEnabled:                     rec.SecretBlindIndexEnabled,
		IsLegacyAdditionalPrivilegesEnabled:         rec.IsLegacyAdditionalPrivilegesEnabled,
		DefaultMembershipRole:                       rec.DefaultMembershipRole,
	}
}

// deletedBy is the "user" or "identity" variant of deletedBySchema; each keeps only its own keys.
type deletedBy struct {
	Type      string    `json:"type"`
	ID        uuid.UUID `json:"id"`
	Email     *string   `json:"email,omitempty"`
	Username  *string   `json:"username,omitempty"`
	FirstName *string   `json:"firstName,omitempty"`
	LastName  *string   `json:"lastName,omitempty"`
	Name      *string   `json:"name,omitempty"`
}

// userDeletedBy sends a user's nullable fields as null rather than omitting them.
type userDeletedBy struct {
	Type      string    `json:"type"`
	ID        uuid.UUID `json:"id"`
	Email     *string   `json:"email"`
	Username  *string   `json:"username"`
	FirstName *string   `json:"firstName"`
	LastName  *string   `json:"lastName"`
}

func toDeletedBy(by *models.DeletedByView) any {
	if by == nil {
		return nil
	}
	if by.Type == models.DeletedByUser {
		return userDeletedBy{Type: by.Type, ID: by.ID, Email: by.Email, Username: by.Username, FirstName: by.FirstName, LastName: by.LastName}
	}
	return deletedBy{Type: by.Type, ID: by.ID, Name: &by.Name}
}

type environment struct {
	Name string    `json:"name"`
	Slug string    `json:"slug"`
	ID   uuid.UUID `json:"id"`
}

type deletedEnvironment struct {
	ID            uuid.UUID `json:"id"`
	Name          string    `json:"name"`
	Slug          string    `json:"slug"`
	DeleteAfter   time.Time `json:"deleteAfter"`
	SoftDeletedAt time.Time `json:"softDeletedAt"`
	DeletedBy     any       `json:"deletedBy"`
}

// projectWithEnv is the TS projectWithEnv schema.
type projectWithEnv struct {
	project
	LegacyID            string               `json:"_id"`
	Environments        []environment        `json:"environments"`
	DeletedEnvironments []deletedEnvironment `json:"deletedEnvironments"`
	Roles               []service.ListedRole `json:"roles,omitempty"`
}

func toProjectWithEnv(d service.ProjectDetails) projectWithEnv {
	out := projectWithEnv{
		project: toProject(d.Project), LegacyID: d.Project.ID(),
		Roles:               d.Roles,
		Environments:        make([]environment, len(d.Environments)),
		DeletedEnvironments: make([]deletedEnvironment, len(d.DeletedEnvironments)),
	}
	for i, e := range d.Environments {
		out.Environments[i] = environment{Name: e.Name, Slug: e.Slug, ID: e.ID}
	}
	for i, e := range d.DeletedEnvironments {
		out.DeletedEnvironments[i] = deletedEnvironment{
			ID: e.ID, Name: e.Name, Slug: e.Slug, DeleteAfter: e.DeleteAfter, SoftDeletedAt: e.SoftDeletedAt,
			DeletedBy: toDeletedBy(e.DeletedBy),
		}
	}
	return out
}

type listReq struct {
	IncludeRoles string `query:"includeRoles" default:"false" validate:"oneof=true false" enum:"true,false" doc:"Include custom project roles in the response."`
	Type         string `query:"type" validate:"omitempty,oneof=secret-manager cert-manager kms secret-scanning pam agent-vault infra-management" enum:"secret-manager,cert-manager,kms,secret-scanning,pam,agent-vault,infra-management" doc:"The type of project to filter by."`
	Limit        *int   `query:"limit" validate:"omitempty,min=1,max=100" doc:"The maximum number of projects to return."`
	Offset       int    `query:"offset" default:"0" validate:"min=0" doc:"The number of projects to skip."`
}

type listRes struct {
	Projects   []projectWithEnv `json:"projects"`
	TotalCount int              `json:"totalCount"`
}

type getReq struct {
	ProjectID string `path:"projectId" doc:"The ID of the project."`
}

type getRes struct {
	Project projectWithEnv `json:"project"`
}

type getBySlugReq struct {
	Slug string `path:"slug" validate:"required,max=64" doc:"The slug of the project to get."`
}

type searchReq struct {
	Body struct {
		Limit          *int     `json:"limit"`
		Offset         int      `json:"offset"`
		Type           string   `json:"type" validate:"omitempty,oneof=secret-manager cert-manager kms secret-scanning pam agent-vault infra-management"`
		OrderBy        string   `json:"orderBy" validate:"omitempty,oneof=name createdAt"`
		OrderDirection string   `json:"orderDirection" validate:"omitempty,oneof=asc desc"`
		ProjectIDs     []string `json:"projectIds"`
		Name           *string  `json:"name"`
	}
}

type permissionsReq struct {
	ProjectID string `path:"projectId"`
}

type permissionsRes struct {
	Data service.PermissionView `json:"data"`
}

type searchedProject struct {
	project
	IsMember       bool `json:"isMember"`
	IsDirectMember bool `json:"isDirectMember"`
}

type searchRes struct {
	Projects   []searchedProject `json:"projects"`
	TotalCount int               `json:"totalCount"`
}

type listDeletedReq struct {
	Type string `query:"type" validate:"omitempty,oneof=secret-manager cert-manager kms secret-scanning pam agent-vault infra-management" enum:"secret-manager,cert-manager,kms,secret-scanning,pam,agent-vault,infra-management" doc:"The type of project to filter by."`
}

type deletedProject struct {
	ID            string    `json:"id"`
	Name          string    `json:"name"`
	Type          string    `json:"type"`
	DeleteAfter   time.Time `json:"deleteAfter"`
	SoftDeletedAt time.Time `json:"softDeletedAt"`
	DeletedBy     any       `json:"deletedBy"`
}

type listDeletedRes struct {
	Projects []deletedProject `json:"projects"`
}

type accessibleProject struct {
	ID    string    `json:"id"`
	OrgID uuid.UUID `json:"orgId"`
	Name  string    `json:"name"`
	Slug  string    `json:"slug"`
	Type  string    `json:"type"`
}

type accessibleRes struct {
	Projects []accessibleProject `json:"projects"`
}

var searchNamePattern = regexp.MustCompile(`^[a-zA-Z0-9 -]*$`)

// Register mounts the routes relative to /api/v1/projects. The static paths are registered
// before /{projectId} reads them as an id.
func (h *Handler) Register(r *route.Router) {
	h.registerWrites(r)
	h.registerProjectUsers(r)
	h.registerUpgrade(r)
	h.registerBlindIndex(r)
	h.registerServiceTokens(r)
	h.registerIntegrations(r)
	h.registerFolderTree(r)
	tags := []string{"Projects"}

	route.Register(r, route.Route[route.Empty, accessibleRes]{
		Method: http.MethodGet, Path: "/accessible-with-sub-orgs",
		OperationID: "listAccessibleProjectsWithSubOrgs", Hidden: true, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, _ *route.Empty) (*accessibleRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projects, err := h.svc.ListAccessibleWithSubOrgs(ctx, actor)
			if err != nil {
				return nil, err
			}
			res := &accessibleRes{Projects: make([]accessibleProject, 0, len(projects))}
			for _, project := range projects {
				res.Projects = append(res.Projects, accessibleProject{
					ID: project.ID(), OrgID: project.OrgID(), Name: project.Name(), Slug: project.Slug(), Type: string(project.Type()),
				})
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/",
		OperationID: "listProjects", Description: "List projects", Tags: tags, RateLimit: route.ReadLimit,
		Auth:    route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: h.listProjects,
	})

	route.Register(r, route.Route[permissionsReq, permissionsRes]{
		Method: http.MethodGet, Path: "/{projectId}/permissions",
		OperationID: "getProjectPermissionsV1", RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *permissionsReq) (*permissionsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			data, err := h.svc.GetMyPermissions(ctx, actor, strings.TrimSpace(req.ProjectID))
			if err != nil {
				return nil, err
			}
			return &permissionsRes{Data: data}, nil
		},
	})

	route.Register(r, route.Route[searchReq, searchRes]{
		Method: http.MethodPost, Path: "/search",
		OperationID: "searchProjects", RateLimit: route.ReadLimit,
		Auth:     route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *searchReq) error { return validateSearchName(req.Body.Name) },
		Handler:  h.searchProjects,
	})

	route.Register(r, route.Route[listDeletedReq, listDeletedRes]{
		Method: http.MethodGet, Path: "/deleted",
		OperationID: "listDeletedProjects", Description: "List soft-deleted projects that can still be restored",
		Tags: tags, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *listDeletedReq) (*listDeletedRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			deleted, err := h.svc.ListDeletedProjects(ctx, actor, models.Type(req.Type))
			if err != nil {
				return nil, err
			}
			res := &listDeletedRes{Projects: make([]deletedProject, len(deleted))}
			for i, d := range deleted {
				res.Projects[i] = deletedProject{
					ID: d.ID, Name: d.Name, Type: string(d.Type), DeleteAfter: d.DeleteAfter, SoftDeletedAt: d.SoftDeletedAt,
					DeletedBy: toDeletedBy(d.DeletedBy),
				}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[getBySlugReq, projectWithEnv]{
		Method: http.MethodGet, Path: "/slug/{slug}",
		OperationID: "getProjectBySlug", Description: "Get project details by slug", Tags: tags, RateLimit: route.ReadLimit,
		Auth:    route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: h.getProjectBySlug,
	})

	route.Register(r, route.Route[getReq, getRes]{
		Method: http.MethodGet, Path: "/{projectId}",
		OperationID: "getProjectById", Description: "Get project", Tags: tags, RateLimit: route.ReadLimit,
		Auth:    route.Auth(auth.AuthModeJWT, auth.AuthModeServiceToken, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: h.getProject,
	})
}

func (h *Handler) listProjects(ctx context.Context, req *listReq) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	listed, totalCount, err := h.svc.ListProjects(ctx, actor, service.ListInput{
		Type: models.Type(req.Type), Limit: req.Limit, Offset: req.Offset, IncludeRoles: req.IncludeRoles == "true",
	})
	if err != nil {
		return nil, err
	}
	res := &listRes{Projects: make([]projectWithEnv, len(listed)), TotalCount: totalCount}
	for i, d := range listed {
		res.Projects[i] = toProjectWithEnv(d)
	}
	return res, nil
}

func (h *Handler) searchProjects(ctx context.Context, req *searchReq) (*searchRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	in := service.SearchInput{
		Type: models.Type(req.Body.Type), SortBy: models.SearchSortName, Descending: req.Body.OrderDirection == "desc",
		Limit: 100, Offset: req.Body.Offset,
	}
	if req.Body.Limit != nil {
		in.Limit = *req.Body.Limit
	}
	if req.Body.OrderBy != "" {
		in.SortBy = models.SearchSort(req.Body.OrderBy)
	}
	if req.Body.Name != nil {
		in.Name = strings.TrimSpace(*req.Body.Name)
	}
	for _, id := range req.Body.ProjectIDs {
		in.ProjectIDs = append(in.ProjectIDs, strings.TrimSpace(id))
	}
	hits, totalCount, err := h.svc.SearchProjects(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	res := &searchRes{Projects: make([]searchedProject, len(hits)), TotalCount: totalCount}
	for i, hit := range hits {
		res.Projects[i] = searchedProject{project: toProject(hit.Project), IsMember: hit.IsMember, IsDirectMember: hit.IsDirectMember}
	}
	return res, nil
}

func (h *Handler) getProjectBySlug(ctx context.Context, req *getBySlugReq) (*projectWithEnv, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	details, err := h.svc.GetProjectBySlug(ctx, actor, req.Slug)
	if err != nil {
		return nil, err
	}
	res := toProjectWithEnv(*details)
	return &res, nil
}

func (h *Handler) getProject(ctx context.Context, req *getReq) (*getRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	details, err := h.svc.GetProject(ctx, actor, strings.TrimSpace(req.ProjectID))
	if err != nil {
		return nil, err
	}
	return &getRes{Project: toProjectWithEnv(*details)}, nil
}

func validateSearchName(name *string) error {
	if name != nil && !searchNamePattern.MatchString(strings.TrimSpace(*name)) {
		return errutil.Invalid("Invalid pattern: only alphanumeric characters, spaces, - are allowed.", "name")
	}
	return nil
}
