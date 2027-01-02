package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/orgmembers/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// memberUser is a member's profile on the /api/v1/organization routes: no email verification flag.
type memberUser struct {
	Username   string    `json:"username"`
	Email      *string   `json:"email"`
	FirstName  *string   `json:"firstName"`
	LastName   *string   `json:"lastName"`
	ID         uuid.UUID `json:"id"`
	PublicKey  *string   `json:"publicKey"`
	SuperAdmin *bool     `json:"superAdmin"`
}

func toMemberUser(u models.User) memberUser {
	return memberUser{Username: u.Username, Email: u.Email, FirstName: u.FirstName, LastName: u.LastName, ID: u.ID,
		PublicKey: u.PublicKey, SuperAdmin: u.SuperAdmin}
}

// groupOnlyUser is a user reaching the org only through groups; the group query selects no public key.
type groupOnlyUser struct {
	Username   string    `json:"username"`
	Email      *string   `json:"email"`
	FirstName  *string   `json:"firstName"`
	LastName   *string   `json:"lastName"`
	ID         uuid.UUID `json:"id"`
	SuperAdmin *bool     `json:"superAdmin"`
}

type v1Membership struct {
	ID                  uuid.UUID  `json:"id"`
	Role                string     `json:"role"`
	Status              string     `json:"status"`
	InviteEmail         *string    `json:"inviteEmail"`
	OrgID               uuid.UUID  `json:"orgId"`
	RoleID              *uuid.UUID `json:"roleId"`
	IsActive            bool       `json:"isActive"`
	LastLoginAuthMethod *string    `json:"lastLoginAuthMethod"`
	LastLoginTime       *time.Time `json:"lastLoginTime"`
	User                memberUser `json:"user"`
}

type usersRes struct {
	Users []v1Membership `json:"users"`
}

type accessMembership struct {
	ID                  uuid.UUID  `json:"id"`
	Role                string     `json:"role"`
	RoleID              *uuid.UUID `json:"roleId"`
	Status              string     `json:"status"`
	InviteEmail         *string    `json:"inviteEmail"`
	IsActive            bool       `json:"isActive"`
	LastLoginAuthMethod *string    `json:"lastLoginAuthMethod"`
	LastLoginTime       *time.Time `json:"lastLoginTime"`
}

type accessGroupRole struct {
	Role   string     `json:"role"`
	RoleID *uuid.UUID `json:"roleId"`
}

type accessGroup struct {
	ID    uuid.UUID         `json:"id"`
	Name  string            `json:"name"`
	Slug  string            `json:"slug"`
	Roles []accessGroupRole `json:"roles"`
}

type userAccess struct {
	User       any               `json:"user"`
	Membership *accessMembership `json:"membership"`
	Groups     []accessGroup     `json:"groups"`
}

type userAccessReq struct {
	OrganizationID string `path:"organizationId" validate:"uuid" doc:"The ID of the organization to list user access for."`
}

type userAccessRes struct {
	Users []userAccess `json:"users"`
}

type customRole struct {
	ID          uuid.UUID       `json:"id"`
	Name        string          `json:"name"`
	Slug        string          `json:"slug"`
	Permissions json.RawMessage `json:"permissions"`
	Description *string         `json:"description"`
}

type orgGroup struct {
	ID         uuid.UUID   `json:"id"`
	OrgID      uuid.UUID   `json:"orgId"`
	Name       string      `json:"name"`
	Slug       string      `json:"slug"`
	CreatedAt  time.Time   `json:"createdAt"`
	UpdatedAt  time.Time   `json:"updatedAt"`
	Role       string      `json:"role"`
	RoleID     *uuid.UUID  `json:"roleId"`
	CustomRole *customRole `json:"customRole,omitempty"`
}

type groupsRes struct {
	Groups []orgGroup `json:"groups"`
}

type availableUser struct {
	ID        uuid.UUID `json:"id"`
	Username  string    `json:"username"`
	Email     *string   `json:"email"`
	FirstName *string   `json:"firstName"`
	LastName  *string   `json:"lastName"`
}

type availableUsersRes struct {
	Users []availableUser `json:"users"`
}

type integrationAuthsRes struct {
	Authorizations []struct{} `json:"authorizations"`
}

type messageRes struct {
	Message string `json:"message"`
}

type trackingStatusRes struct {
	Status           string  `json:"status"`
	Message          *string `json:"message,omitempty"`
	ProjectsTotal    int     `json:"projectsTotal"`
	ProjectsDone     int     `json:"projectsDone"`
	SecretsProcessed int     `json:"secretsProcessed"`
}

// RegisterV1 mounts the member routes of /api/v1/organization.
func (h *Handler) RegisterV1(r *route.Router) {
	jwtOrOAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	route.Register(r, route.Route[orgReq, usersRes]{
		Method: http.MethodGet, Path: "/{organizationId}/users", OperationID: "listOrganizationUsers",
		RateLimit: route.ReadLimit, Auth: jwtOrOAuth, Handler: h.users,
	})
	route.Register(r, route.Route[userAccessReq, userAccessRes]{
		Method: http.MethodGet, Path: "/{organizationId}/user-access", OperationID: "listOrganizationUserAccess",
		Description: "List every user with access to the organization, through a direct membership, through groups, or both",
		RateLimit:   route.ReadLimit, Auth: jwtOrOAuth, Handler: h.userAccess,
	})
	route.Register(r, route.Route[orgReq, groupsRes]{
		Method: http.MethodGet, Path: "/{organizationId}/groups", OperationID: "listOrganizationGroups", Deprecated: true,
		Description: "Deprecated: Use GET /api/v1/organizations/memberships/groups instead.", Auth: jwtOrOAuth, Handler: h.groups,
	})
	route.Register(r, route.Route[route.Empty, availableUsersRes]{
		Method: http.MethodGet, Path: "/users/available", OperationID: "listAvailableOrganizationUsers",
		Auth: jwtOrOAuth, Handler: h.availableUsers,
	})
	route.Register(r, route.Route[orgReq, integrationAuthsRes]{
		Method: http.MethodGet, Path: "/{organizationId}/integration-authorizations",
		OperationID: "listOrganizationIntegrationAuthorizations", RateLimit: route.ReadLimit, Auth: jwtOrOAuth,
		Handler: func(context.Context, *orgReq) (*integrationAuthsRes, error) {
			return nil, errutil.NotImplemented("Listing integration authorizations is not yet supported by this server")
		},
	})
	route.Register(r, route.Route[route.Empty, messageRes]{
		Method: http.MethodPost, Path: "/secret-value-tracking", OperationID: "enableOrgWideSecretValueTracking",
		Description: "Start the backfill that makes every secret value in the organization searchable", Hidden: true,
		RateLimit: route.WriteLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(context.Context, *route.Empty) (*messageRes, error) {
			return nil, errutil.NotImplemented("Secret value tracking is not yet supported by this server")
		},
	})
	route.Register(r, route.Route[route.Empty, trackingStatusRes]{
		Method: http.MethodGet, Path: "/secret-value-tracking/status", OperationID: "getOrgWideSecretValueTrackingStatus",
		Description: "Report progress of the org-wide secret value tracking backfill", Hidden: true,
		RateLimit: route.ReadLimit, Auth: jwtOrOAuth,
		Handler: func(context.Context, *route.Empty) (*trackingStatusRes, error) {
			return nil, errutil.NotImplemented("Secret value tracking is not yet supported by this server")
		},
	})
}

func (h *Handler) users(ctx context.Context, req *orgReq) (*usersRes, error) {
	actor, orgID, err := actorAndOrg(ctx, req.OrganizationID)
	if err != nil {
		return nil, err
	}
	members, err := h.service.ListMembers(ctx, actor, orgID)
	if err != nil {
		return nil, err
	}
	res := &usersRes{Users: make([]v1Membership, len(members))}
	for i, m := range members {
		res.Users[i] = v1Membership{ID: m.ID, Role: m.Role, Status: m.EffectiveStatus(), InviteEmail: m.InviteEmail,
			OrgID: m.OrgID, RoleID: m.RoleID, IsActive: m.IsActive, LastLoginAuthMethod: m.LastLoginAuthMethod,
			LastLoginTime: m.LastLoginTime, User: toMemberUser(m.User)}
	}
	return res, nil
}

func (h *Handler) userAccess(ctx context.Context, req *userAccessReq) (*userAccessRes, error) {
	actor, orgID, err := actorAndOrg(ctx, req.OrganizationID)
	if err != nil {
		return nil, err
	}
	access, err := h.service.ListUserAccess(ctx, actor, orgID)
	if err != nil {
		return nil, err
	}
	res := &userAccessRes{Users: make([]userAccess, len(access))}
	for i, a := range access {
		groups := make([]accessGroup, len(a.Groups))
		for j, g := range a.Groups {
			roles := make([]accessGroupRole, len(g.Roles))
			for k, r := range g.Roles {
				roles[k] = accessGroupRole{Role: r.Role, RoleID: r.RoleID}
			}
			groups[j] = accessGroup{ID: g.ID, Name: g.Name, Slug: g.Slug, Roles: roles}
		}
		entry := userAccess{Groups: groups}
		if m := a.Membership; m != nil {
			entry.User = toMemberUser(a.User)
			entry.Membership = &accessMembership{ID: m.ID, Role: m.Role, RoleID: m.RoleID, Status: m.EffectiveStatus(),
				InviteEmail: m.InviteEmail, IsActive: m.IsActive, LastLoginAuthMethod: m.LastLoginAuthMethod,
				LastLoginTime: m.LastLoginTime}
		} else {
			u := a.User
			entry.User = groupOnlyUser{Username: u.Username, Email: u.Email, FirstName: u.FirstName, LastName: u.LastName,
				ID: u.ID, SuperAdmin: u.SuperAdmin}
		}
		res.Users[i] = entry
	}
	return res, nil
}

func (h *Handler) groups(ctx context.Context, req *orgReq) (*groupsRes, error) {
	actor, orgID, err := actorAndOrg(ctx, req.OrganizationID)
	if err != nil {
		return nil, err
	}
	groups, err := h.service.ListGroups(ctx, actor, orgID)
	if err != nil {
		return nil, err
	}
	res := &groupsRes{Groups: make([]orgGroup, len(groups))}
	for i, g := range groups {
		res.Groups[i] = orgGroup{ID: g.ID, OrgID: g.OrgID, Name: g.Name, Slug: g.Slug, CreatedAt: g.CreatedAt,
			UpdatedAt: g.UpdatedAt, Role: g.Role, RoleID: g.RoleID}
		if cr := g.CustomRole; cr != nil {
			res.Groups[i].CustomRole = &customRole{ID: cr.ID, Name: cr.Name, Slug: cr.Slug,
				Permissions: json.RawMessage(cr.Permissions), Description: cr.Description}
		}
	}
	return res, nil
}

func (h *Handler) availableUsers(ctx context.Context, _ *route.Empty) (*availableUsersRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	users, err := h.service.ListAvailableUsers(ctx, actor)
	if err != nil {
		return nil, err
	}
	res := &availableUsersRes{Users: make([]availableUser, len(users))}
	for i, u := range users {
		res.Users[i] = availableUser{ID: u.ID, Username: u.Username, Email: u.Email, FirstName: u.FirstName, LastName: u.LastName}
	}
	return res, nil
}
