// Package handler serves the organization user membership routes of /api/v2/organizations.
package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/orgmembers/models"
	"github.com/infisical/api/internal/domain/platform/orgmembers/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	service *service.Service
}

func New(svc *service.Service) *Handler { return &Handler{service: svc} }

type user struct {
	Username        string    `json:"username"`
	Email           *string   `json:"email"`
	IsEmailVerified *bool     `json:"isEmailVerified"`
	FirstName       *string   `json:"firstName"`
	LastName        *string   `json:"lastName"`
	ID              uuid.UUID `json:"id"`
	PublicKey       *string   `json:"publicKey"`
}

func toUser(u models.User) user {
	return user{Username: u.Username, Email: u.Email, IsEmailVerified: u.IsEmailVerified, FirstName: u.FirstName,
		LastName: u.LastName, ID: u.ID, PublicKey: u.PublicKey}
}

type membership struct {
	ID                  uuid.UUID  `json:"id"`
	Role                string     `json:"role"`
	Status              string     `json:"status"`
	InviteEmail         *string    `json:"inviteEmail"`
	OrgID               uuid.UUID  `json:"orgId"`
	RoleID              *uuid.UUID `json:"roleId"`
	IsActive            bool       `json:"isActive"`
	LastLoginAuthMethod *string    `json:"lastLoginAuthMethod"`
	LastLoginTime       *time.Time `json:"lastLoginTime"`
	User                user       `json:"user"`
}

func toMembership(m models.Member) membership {
	return membership{ID: m.ID, Role: m.Role, Status: m.EffectiveStatus(), InviteEmail: m.InviteEmail, OrgID: m.OrgID,
		RoleID: m.RoleID, IsActive: m.IsActive, LastLoginAuthMethod: m.LastLoginAuthMethod, LastLoginTime: m.LastLoginTime,
		User: toUser(m.User)}
}

type metadataEntry struct {
	ID    uuid.UUID `json:"id"`
	Key   string    `json:"key"`
	Value string    `json:"value"`
}

type membershipDetail struct {
	membership
	CustomRoleSlug *string         `json:"customRoleSlug"`
	Metadata       []metadataEntry `json:"metadata"`
}

type orgReq struct {
	OrganizationID string `path:"organizationId" doc:"The ID of the organization."`
}

type membershipReq struct {
	OrganizationID string `path:"organizationId" doc:"The ID of the organization."`
	MembershipID   string `path:"membershipId" doc:"The ID of the membership."`
}

type listRes struct {
	Users []membership `json:"users"`
}

type getRes struct {
	Membership membershipDetail `json:"membership"`
}

type environment struct {
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type workspace struct {
	ID           string        `json:"id"`
	Name         string        `json:"name"`
	Slug         string        `json:"slug"`
	Organization uuid.UUID     `json:"organization"`
	Environments []environment `json:"environments"`
}

type workspacesRes struct {
	Workspaces []workspace `json:"workspaces"`
}

type projectMembershipsReq struct {
	OrganizationID     string  `path:"organizationId" doc:"The ID of the organization."`
	MembershipID       string  `path:"membershipId" doc:"The ID of the organization membership."`
	Limit              *int    `query:"limit" validate:"omitempty,min=1,max=100" doc:"The number of project memberships to return."`
	Offset             int     `query:"offset" default:"0" validate:"min=0" doc:"The number of project memberships to skip."`
	Search             *string `query:"search" validate:"omitempty,max=255" doc:"Filter project memberships by project name."`
	OrderDirection     string  `query:"orderDirection" default:"asc" enum:"asc,desc" validate:"oneof=asc desc" doc:"The direction to order project memberships by project name."`
	ExcludeProjectType *string `query:"excludeProjectType" enum:"secret-manager,cert-manager,kms,secret-scanning,pam,agent-vault,infra-management" validate:"omitempty,oneof=secret-manager cert-manager kms secret-scanning pam agent-vault infra-management" doc:"Exclude project memberships of this project type."`
}

type projectRole struct {
	ID                       uuid.UUID  `json:"id"`
	Role                     string     `json:"role"`
	CustomRoleID             *uuid.UUID `json:"customRoleId"`
	CustomRoleName           *string    `json:"customRoleName"`
	CustomRoleSlug           *string    `json:"customRoleSlug"`
	IsTemporary              bool       `json:"isTemporary"`
	TemporaryMode            *string    `json:"temporaryMode"`
	TemporaryRange           *string    `json:"temporaryRange"`
	TemporaryAccessStartTime *time.Time `json:"temporaryAccessStartTime"`
	TemporaryAccessEndTime   *time.Time `json:"temporaryAccessEndTime"`
}

type projectSummary struct {
	Name string `json:"name"`
	ID   string `json:"id"`
	Type string `json:"type"`
}

// projectUser is a sanitized user as the project membership query selects it: no email verification flag.
type projectUser struct {
	Username  string    `json:"username"`
	Email     *string   `json:"email"`
	FirstName *string   `json:"firstName"`
	LastName  *string   `json:"lastName"`
	ID        uuid.UUID `json:"id"`
	PublicKey *string   `json:"publicKey"`
}

type projectMembership struct {
	ID        uuid.UUID      `json:"id"`
	UserID    uuid.UUID      `json:"userId"`
	ProjectID string         `json:"projectId"`
	User      projectUser    `json:"user"`
	Project   projectSummary `json:"project"`
	Roles     []projectRole  `json:"roles"`
}

type projectMembershipsRes struct {
	TotalCount  int                 `json:"totalCount"`
	Memberships []projectMembership `json:"memberships"`
}

type updateReq struct {
	OrganizationID string `path:"organizationId" doc:"The ID of the organization."`
	MembershipID   string `path:"membershipId" doc:"The ID of the membership to update."`
	Body           struct {
		Role     *string `json:"role" doc:"The new role of the membership."`
		IsActive *bool   `json:"isActive" doc:"The active status of the membership."`
		Metadata []struct {
			Key   string `json:"key" validate:"required" doc:"The key of the metadata entry."`
			Value string `json:"value" validate:"required" doc:"The value of the metadata entry."`
		} `json:"metadata" doc:"The metadata of the membership."`
	}
}

type bulkDeleteReq struct {
	OrganizationID string `path:"organizationId" doc:"The ID of the organization."`
	Body           struct {
		MembershipIDs []string `json:"membershipIds" validate:"required,min=1" doc:"The IDs of the memberships to delete."`
	}
}

type membershipRes struct {
	Membership membership `json:"membership"`
}

type membershipsRes struct {
	Memberships []membership `json:"memberships"`
}

var tags = []string{"Organizations"}

// parseOrgID reads an id that is not a uuid as another organization's id: no token is scoped to it.
func parseOrgID(actor *auth.Identity, raw string) (uuid.UUID, error) {
	orgID, err := uuid.Parse(raw)
	if err != nil {
		return uuid.Nil, errutil.Forbidden("Your token is scoped to organization with ID %s, but this resource belongs to a different organization.", actor.OrgID)
	}
	return orgID, nil
}

func actorAndOrg(ctx context.Context, rawOrgID string) (*auth.Identity, uuid.UUID, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, uuid.Nil, err
	}
	orgID, err := parseOrgID(actor, rawOrgID)
	return actor, orgID, err
}

// errWritesNotPorted refuses membership writes until their cleanup (project access revocation, PAM session
// termination, seat sync and the revoked-access audit log) is available here.
func errWritesNotPorted() error {
	return errutil.NotImplemented("Changing organization memberships is not yet supported by this server")
}

func (h *Handler) Register(r *route.Router) {
	allAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	route.Register(r, route.Route[orgReq, listRes]{
		Method: http.MethodGet, Path: "/{organizationId}/memberships", OperationID: "listOrgMemberships",
		Description: "Return organization user memberships", Tags: tags, RateLimit: route.ReadLimit, Auth: allAuth,
		Handler: h.list,
	})
	route.Register(r, route.Route[orgReq, workspacesRes]{
		Method: http.MethodGet, Path: "/{organizationId}/workspaces", OperationID: "listOrgProjects",
		Description: "Return projects in organization that user is apart of", Tags: tags, RateLimit: route.ReadLimit,
		Auth: allAuth, Handler: h.workspaces,
	})
	route.Register(r, route.Route[membershipReq, getRes]{
		Method: http.MethodGet, Path: "/{organizationId}/memberships/{membershipId}", OperationID: "getOrgMembership",
		Description: "Get organization user membership", RateLimit: route.WriteLimit, Auth: allAuth, Handler: h.get,
	})
	route.Register(r, route.Route[updateReq, membershipRes]{
		Method: http.MethodPatch, Path: "/{organizationId}/memberships/{membershipId}", OperationID: "updateOrgMembership",
		Description: "Update organization user memberships", Tags: tags, RateLimit: route.WriteLimit,
		Auth:    route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(context.Context, *updateReq) (*membershipRes, error) { return nil, errWritesNotPorted() },
	})
	route.Register(r, route.Route[membershipReq, membershipRes]{
		Method: http.MethodDelete, Path: "/{organizationId}/memberships/{membershipId}", OperationID: "deleteOrgMembership",
		Description: "Delete organization user memberships", Tags: tags, RateLimit: route.WriteLimit,
		Auth:    route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey, auth.AuthModeIdentityAccessToken),
		Handler: func(context.Context, *membershipReq) (*membershipRes, error) { return nil, errWritesNotPorted() },
	})
	route.Register(r, route.Route[bulkDeleteReq, membershipsRes]{
		Method: http.MethodDelete, Path: "/{organizationId}/memberships", OperationID: "bulkDeleteOrgMemberships",
		Description: "Bulk delete organization user memberships", Tags: tags, RateLimit: route.WriteLimit,
		Auth:    route.Auth(auth.AuthModeJWT, auth.AuthModeAPIKey, auth.AuthModeIdentityAccessToken),
		Handler: func(context.Context, *bulkDeleteReq) (*membershipsRes, error) { return nil, errWritesNotPorted() },
	})
	route.Register(r, route.Route[projectMembershipsReq, projectMembershipsRes]{
		Method: http.MethodGet, Path: "/{organizationId}/memberships/{membershipId}/project-memberships",
		OperationID: "listProjectMembershipsByOrgMembership", Description: "Get project memberships given organization membership",
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: h.projectMemberships,
	})
}

func (h *Handler) list(ctx context.Context, req *orgReq) (*listRes, error) {
	actor, orgID, err := actorAndOrg(ctx, req.OrganizationID)
	if err != nil {
		return nil, err
	}
	members, err := h.service.ListMembers(ctx, actor, orgID)
	if err != nil {
		return nil, err
	}
	res := &listRes{Users: make([]membership, len(members))}
	for i, m := range members {
		res.Users[i] = toMembership(m)
	}
	return res, nil
}

func (h *Handler) get(ctx context.Context, req *membershipReq) (*getRes, error) {
	actor, orgID, err := actorAndOrg(ctx, req.OrganizationID)
	if err != nil {
		return nil, err
	}
	m, err := h.service.GetMember(ctx, actor, orgID, req.MembershipID)
	if err != nil {
		return nil, err
	}
	metadata := make([]metadataEntry, len(m.Metadata))
	for i, e := range m.Metadata {
		metadata[i] = metadataEntry{ID: e.ID, Key: e.Key, Value: e.Value}
	}
	return &getRes{Membership: membershipDetail{membership: toMembership(m.Member), CustomRoleSlug: m.CustomRoleSlug, Metadata: metadata}}, nil
}

func (h *Handler) workspaces(ctx context.Context, req *orgReq) (*workspacesRes, error) {
	actor, orgID, err := actorAndOrg(ctx, req.OrganizationID)
	if err != nil {
		return nil, err
	}
	projects, err := h.service.ListProjects(ctx, actor, orgID)
	if err != nil {
		return nil, err
	}
	res := &workspacesRes{Workspaces: make([]workspace, len(projects))}
	for i, p := range projects {
		envs := make([]environment, len(p.Environments))
		for j, e := range p.Environments {
			envs[j] = environment{Name: e.Name, Slug: e.Slug}
		}
		res.Workspaces[i] = workspace{ID: p.ID, Name: p.Name, Slug: p.Slug, Organization: p.OrgID, Environments: envs}
	}
	return res, nil
}

func (h *Handler) projectMemberships(ctx context.Context, req *projectMembershipsReq) (*projectMembershipsRes, error) {
	actor, orgID, err := actorAndOrg(ctx, req.OrganizationID)
	if err != nil {
		return nil, err
	}
	q := models.ProjectMembershipQuery{OrgID: orgID, Limit: req.Limit, Offset: req.Offset, Descending: req.OrderDirection == "desc"}
	if req.Search != nil {
		q.Search = *req.Search
	}
	if req.ExcludeProjectType != nil {
		q.ExcludeProjectType = *req.ExcludeProjectType
	}
	page, err := h.service.ListProjectMemberships(ctx, actor, req.MembershipID, q)
	if err != nil {
		return nil, err
	}
	res := &projectMembershipsRes{TotalCount: page.TotalCount, Memberships: make([]projectMembership, len(page.Memberships))}
	for i, pm := range page.Memberships {
		roles := make([]projectRole, len(pm.Roles))
		for j, r := range pm.Roles {
			roles[j] = projectRole{ID: r.ID, Role: r.Role, CustomRoleID: r.CustomRoleID, CustomRoleName: r.CustomRoleName,
				CustomRoleSlug: r.CustomRoleSlug, IsTemporary: r.IsTemporary, TemporaryMode: r.TemporaryMode,
				TemporaryRange: r.TemporaryRange, TemporaryAccessStartTime: r.TemporaryAccessStartTime,
				TemporaryAccessEndTime: r.TemporaryAccessEndTime}
		}
		u := pm.User
		res.Memberships[i] = projectMembership{ID: pm.ID, UserID: u.ID, ProjectID: pm.ProjectID,
			User:    projectUser{Username: u.Username, Email: u.Email, FirstName: u.FirstName, LastName: u.LastName, ID: u.ID, PublicKey: u.PublicKey},
			Project: projectSummary{Name: pm.ProjectName, ID: pm.ProjectID, Type: pm.ProjectType}, Roles: roles}
	}
	return res, nil
}
