// Package handler exposes groups over HTTP.
// Spec: backend/src/ee/routes/v1/group-router.ts and
// backend/src/server/routes/v1/group-org-membership-router.ts.
package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/domain/platform/group/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Handler struct {
	svc *service.Service
}

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

var (
	// Member and identity search matches free-form names and emails: letters and digits of any
	// script, spaces, and the punctuation those values commonly contain.
	memberSearchPattern  = regexp.MustCompile(`^[\p{L}\p{N}\s\-._@+'/:]+$`)
	membersSearchPattern = regexp.MustCompile(`^[a-zA-Z0-9\-.@]+$`)
	projectSearchPattern = regexp.MustCompile(`^[a-zA-Z0-9\-]+$`)
)

const memberSearchInvalidMessage = "Invalid search: only letters, numbers, spaces, and the characters - . _ @ + ' / : are allowed."

// checkSearch trims the search term in place and refuses one with characters outside pattern.
func checkSearch(search **string, pattern *regexp.Regexp, message string) error {
	if *search == nil {
		return nil
	}
	trimmed := strings.TrimSpace(**search)
	*search = &trimmed
	if !pattern.MatchString(trimmed) {
		return errutil.Invalid(message, "search")
	}
	return nil
}

func value(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

type (
	groupUser struct {
		ID            uuid.UUID  `json:"id"`
		Email         *string    `json:"email"`
		Username      string     `json:"username"`
		FirstName     *string    `json:"firstName"`
		LastName      *string    `json:"lastName"`
		IsPartOfGroup bool       `json:"isPartOfGroup"`
		JoinedGroupAt *time.Time `json:"joinedGroupAt"`
	}
	listUsersReq struct {
		ID       uuid.UUID `path:"id" doc:"The ID of the group to list users for."`
		Offset   int       `query:"offset" default:"0" validate:"min=0" doc:"The offset to start from. If you enter 10, it will start from the 10th user."`
		Limit    int       `query:"limit" default:"10" validate:"min=1,max=100" doc:"The number of users to return."`
		Username *string   `query:"username" validate:"omitempty,max=255" doc:"The username to search for."`
		Search   *string   `query:"search" doc:"The text string that user email or name will be filtered by."`
		Filter   *string   `query:"filter" validate:"omitempty,oneof=existingMembers nonMembers" enum:"existingMembers,nonMembers" doc:"Whether to filter the list of returned users. 'existingMembers' will only return existing users in the group, 'nonMembers' will only return users not in the group, undefined will return all users in the organization."`
	}
	listUsersRes struct {
		Users      []groupUser `json:"users"`
		TotalCount int         `json:"totalCount"`
	}

	groupMachineIdentity struct {
		ID            uuid.UUID  `json:"id"`
		Name          string     `json:"name"`
		IsPartOfGroup bool       `json:"isPartOfGroup"`
		JoinedGroupAt *time.Time `json:"joinedGroupAt"`
	}
	listMachineIdentitiesReq struct {
		ID     uuid.UUID `path:"id" doc:"The ID of the group to list machine identities for."`
		Offset int       `query:"offset" default:"0" validate:"min=0" doc:"The offset to start from."`
		Limit  int       `query:"limit" default:"10" validate:"min=1,max=100" doc:"The number of machine identities to return."`
		Search *string   `query:"search" doc:"The text string that machine identity name will be filtered by."`
		Filter *string   `query:"filter" validate:"omitempty,oneof=assignedMachineIdentities nonAssignedMachineIdentities" enum:"assignedMachineIdentities,nonAssignedMachineIdentities" doc:"Whether to filter the list of returned machine identities."`
	}
	listMachineIdentitiesRes struct {
		MachineIdentities []groupMachineIdentity `json:"machineIdentities"`
		TotalCount        int                    `json:"totalCount"`
	}

	memberUser struct {
		ID        string  `json:"id"`
		FirstName *string `json:"firstName"`
		LastName  *string `json:"lastName"`
		Email     *string `json:"email"`
		Username  string  `json:"username"`
	}
	memberMachineIdentity struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	// groupMember carries `user` or `machineIdentity` depending on `type`.
	groupMember struct {
		ID              string                 `json:"id"`
		JoinedGroupAt   *time.Time             `json:"joinedGroupAt"`
		Type            models.MemberType      `json:"type"`
		User            *memberUser            `json:"user,omitempty"`
		MachineIdentity *memberMachineIdentity `json:"machineIdentity,omitempty"`
	}
	listMembersReq struct {
		ID               uuid.UUID `path:"id" doc:"The ID of the group to list members for."`
		Offset           int       `query:"offset" default:"0" validate:"min=0" doc:"The offset to start from."`
		Limit            int       `query:"limit" default:"10" validate:"min=1,max=100" doc:"The number of members to return."`
		Search           *string   `query:"search" doc:"The text string that member email or name will be filtered by."`
		OrderBy          *string   `query:"orderBy" validate:"omitempty,oneof=name" enum:"name" doc:"The column to order members by."`
		OrderDirection   *string   `query:"orderDirection" validate:"omitempty,oneof=asc desc" enum:"asc,desc" doc:"The direction to order members in."`
		MemberTypeFilter []string  `query:"memberTypeFilter" validate:"dive,oneof=users machineIdentities" doc:"Filter members by type. Can be a single value or an array of values."`
	}
	listMembersRes struct {
		Members    []groupMember `json:"members"`
		TotalCount int           `json:"totalCount"`
	}

	groupProject struct {
		ID            string     `json:"id"`
		Name          string     `json:"name"`
		Slug          string     `json:"slug"`
		Description   *string    `json:"description"`
		Type          string     `json:"type"`
		JoinedGroupAt *time.Time `json:"joinedGroupAt"`
	}
	listProjectsReq struct {
		ID             uuid.UUID `path:"id" doc:"The ID of the group to list projects for."`
		Offset         int       `query:"offset" default:"0" validate:"min=0" doc:"The offset to start from."`
		Limit          int       `query:"limit" default:"10" validate:"min=1,max=100" doc:"The number of projects to return."`
		Search         *string   `query:"search" doc:"The text string that project name or slug will be filtered by."`
		Filter         *string   `query:"filter" validate:"omitempty,oneof=assignedProjects unassignedProjects" enum:"assignedProjects,unassignedProjects" doc:"Whether to filter the list of returned projects."`
		OrderBy        string    `query:"orderBy" default:"name" validate:"oneof=name" enum:"name" doc:"The column to order projects by."`
		OrderDirection string    `query:"orderDirection" default:"asc" validate:"oneof=asc desc" enum:"asc,desc" doc:"The direction to order projects in."`
	}
	listProjectsRes struct {
		Projects   []groupProject `json:"projects"`
		TotalCount int            `json:"totalCount"`
	}

	groupIDReq struct {
		ID uuid.UUID `path:"id" doc:"The ID of the group."`
	}
	machineIdentityReq struct {
		ID                uuid.UUID `path:"id" doc:"The ID of the group."`
		MachineIdentityID uuid.UUID `path:"machineIdentityId" doc:"The ID of the machine identity."`
	}

	availableGroup struct {
		ID   uuid.UUID `json:"id"`
		Name string    `json:"name"`
		Slug string    `json:"slug"`
	}
	listAvailableRes struct {
		Groups []availableGroup `json:"groups"`
	}
)

var readAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

// Register mounts the group routes; the prefix is /api/v1/groups.
func (h *Handler) Register(r *route.Router) {
	tags := []string{"Groups"}

	route.Register(r, route.Route[listUsersReq, listUsersRes]{
		Method: http.MethodGet, Path: "/{id}/users", OperationID: "listGroupUsers", Tags: tags,
		RateLimit: route.ReadLimit, Auth: readAuth,
		Validate: func(_ context.Context, req *listUsersReq) error {
			if req.Username != nil {
				trimmed := strings.TrimSpace(*req.Username)
				req.Username = &trimmed
			}
			return checkSearch(&req.Search, memberSearchPattern, memberSearchInvalidMessage)
		},
		Handler: func(ctx context.Context, req *listUsersReq) (*listUsersRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			users, total, err := h.svc.ListUsers(ctx, actor, &service.ListUsersInput{
				GroupID: req.ID, Offset: req.Offset, Limit: req.Limit, Username: value(req.Username),
				Search: value(req.Search), Filter: models.UserFilter(value(req.Filter)),
			})
			if err != nil {
				return nil, err
			}
			res := &listUsersRes{Users: make([]groupUser, len(users)), TotalCount: total}
			for i, u := range users {
				res.Users[i] = groupUser{
					ID: u.ID, Email: u.Email, Username: u.Username, FirstName: u.FirstName, LastName: u.LastName,
					IsPartOfGroup: u.IsPartOfGroup, JoinedGroupAt: u.JoinedGroupAt,
				}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[listMachineIdentitiesReq, listMachineIdentitiesRes]{
		Method: http.MethodGet, Path: "/{id}/machine-identities", OperationID: "listGroupMachineIdentities", Tags: tags,
		RateLimit: route.ReadLimit, Auth: readAuth,
		Validate: func(_ context.Context, req *listMachineIdentitiesReq) error {
			return checkSearch(&req.Search, memberSearchPattern, memberSearchInvalidMessage)
		},
		Handler: func(ctx context.Context, req *listMachineIdentitiesReq) (*listMachineIdentitiesRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			identities, total, err := h.svc.ListMachineIdentities(ctx, actor, &service.ListMachineIdentitiesInput{
				GroupID: req.ID, Offset: req.Offset, Limit: req.Limit, Search: value(req.Search),
				Filter: models.MachineIdentityFilter(value(req.Filter)),
			})
			if err != nil {
				return nil, err
			}
			res := &listMachineIdentitiesRes{MachineIdentities: make([]groupMachineIdentity, len(identities)), TotalCount: total}
			for i, identity := range identities {
				res.MachineIdentities[i] = groupMachineIdentity{
					ID: identity.ID, Name: identity.Name, IsPartOfGroup: identity.IsPartOfGroup, JoinedGroupAt: identity.JoinedGroupAt,
				}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[listMembersReq, listMembersRes]{
		Method: http.MethodGet, Path: "/{id}/members", OperationID: "listGroupMembers", Tags: tags,
		RateLimit: route.ReadLimit, Auth: readAuth,
		Validate: func(_ context.Context, req *listMembersReq) error {
			return checkSearch(&req.Search, membersSearchPattern, "Invalid pattern: only alphanumeric characters, -, ., @ are allowed.")
		},
		Handler: func(ctx context.Context, req *listMembersReq) (*listMembersRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in := service.ListMembersInput{
				GroupID: req.ID, Offset: req.Offset, Limit: req.Limit, Search: value(req.Search),
				Descending: value(req.OrderDirection) == "desc",
			}
			for _, kind := range req.MemberTypeFilter {
				if kind == "users" {
					in.MemberTypes = append(in.MemberTypes, models.MemberTypeUser)
				} else {
					in.MemberTypes = append(in.MemberTypes, models.MemberTypeMachineIdentity)
				}
			}
			members, total, err := h.svc.ListMembers(ctx, actor, &in)
			if err != nil {
				return nil, err
			}
			res := &listMembersRes{Members: make([]groupMember, len(members)), TotalCount: total}
			for i, m := range members {
				wire := groupMember{ID: m.ID, JoinedGroupAt: m.JoinedGroupAt, Type: m.Type}
				if m.Type == models.MemberTypeUser {
					wire.User = &memberUser{ID: m.ID, FirstName: m.FirstName, LastName: m.LastName, Email: m.Email, Username: m.Username}
				} else {
					wire.MachineIdentity = &memberMachineIdentity{ID: m.ID, Name: m.IdentityName}
				}
				res.Members[i] = wire
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[listProjectsReq, listProjectsRes]{
		Method: http.MethodGet, Path: "/{id}/projects", OperationID: "listGroupProjects", Tags: tags,
		RateLimit: route.ReadLimit, Auth: readAuth,
		Validate: func(_ context.Context, req *listProjectsReq) error {
			return checkSearch(&req.Search, projectSearchPattern, "Invalid pattern: only alphanumeric characters, - are allowed.")
		},
		Handler: func(ctx context.Context, req *listProjectsReq) (*listProjectsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projects, total, err := h.svc.ListProjects(ctx, actor, &service.ListProjectsInput{
				GroupID: req.ID, Offset: req.Offset, Limit: req.Limit, Search: value(req.Search),
				Filter: models.ProjectFilter(value(req.Filter)), Descending: req.OrderDirection == "desc",
			})
			if err != nil {
				return nil, err
			}
			res := &listProjectsRes{Projects: make([]groupProject, len(projects)), TotalCount: total}
			for i, p := range projects {
				res.Projects[i] = groupProject{
					ID: p.ID, Name: p.Name, Slug: p.Slug, Description: p.Description, Type: p.Type, JoinedGroupAt: p.JoinedGroupAt,
				}
			}
			return res, nil
		},
	})

	h.registerWrites(r, tags)
}

func (h *Handler) registerWrites(r *route.Router, tags []string) {
	writeAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[groupIDReq, deletedGroupRes]{
		Method: http.MethodDelete, Path: "/{id}", OperationID: "deleteGroup", Tags: tags,
		RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *groupIDReq) (*deletedGroupRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			group, err := h.svc.DeleteGroup(ctx, actor, req.ID)
			if err != nil {
				return nil, err
			}
			return &deletedGroupRes{
				ID: group.ID, OrgID: group.OwnerOrgID, Name: group.Name, Slug: group.Slug,
				CreatedAt: group.CreatedAt, UpdatedAt: group.UpdatedAt,
			}, nil
		},
	})
	route.Register(r, route.Route[machineIdentityReq, machineIdentityWriteRes]{
		Method: http.MethodPost, Path: "/{id}/machine-identities/{machineIdentityId}", OperationID: "addMachineIdentityToGroup", Tags: tags,
		RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *machineIdentityReq) (*machineIdentityWriteRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.svc.AddMachineIdentity(ctx, actor, req.ID, req.MachineIdentityID); err != nil {
				return nil, err
			}
			return &machineIdentityWriteRes{ID: req.MachineIdentityID.String()}, nil
		},
	})
	route.Register(r, route.Route[machineIdentityReq, machineIdentityWriteRes]{
		Method: http.MethodDelete, Path: "/{id}/machine-identities/{machineIdentityId}", OperationID: "removeMachineIdentityFromGroup", Tags: tags,
		RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *machineIdentityReq) (*machineIdentityWriteRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.svc.RemoveMachineIdentity(ctx, actor, req.ID, req.MachineIdentityID); err != nil {
				return nil, err
			}
			return &machineIdentityWriteRes{ID: req.MachineIdentityID.String()}, nil
		},
	})
}

// RegisterOrganization mounts the route served under /api/v1/organization.
func (h *Handler) RegisterOrganization(r *route.Router) {
	route.Register(r, route.Route[route.Empty, listAvailableRes]{
		Method: http.MethodGet, Path: "/available-groups", OperationID: "listAvailableOrganizationGroups", Tags: []string{"Groups"},
		Description: "List available groups from parent org for linking to sub-organization",
		RateLimit:   route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, _ *route.Empty) (*listAvailableRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			groups, err := h.svc.ListAvailable(ctx, actor)
			if err != nil {
				return nil, err
			}
			res := &listAvailableRes{Groups: make([]availableGroup, len(groups))}
			for i, g := range groups {
				res.Groups[i] = availableGroup{ID: g.ID, Name: g.Name, Slug: g.Slug}
			}
			return res, nil
		},
	})
}
