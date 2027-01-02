package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	groupmodels "github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type membershipRole struct {
	ID                       uuid.UUID  `json:"id"`
	Role                     string     `json:"role"`
	CustomRoleName           *string    `json:"customRoleName"`
	CustomRoleSlug           *string    `json:"customRoleSlug"`
	IsTemporary              bool       `json:"isTemporary"`
	TemporaryMode            *string    `json:"temporaryMode"`
	TemporaryRange           *string    `json:"temporaryRange"`
	TemporaryAccessStartTime *time.Time `json:"temporaryAccessStartTime"`
	TemporaryAccessEndTime   *time.Time `json:"temporaryAccessEndTime"`
	CreatedAt                time.Time  `json:"createdAt"`
	UpdatedAt                time.Time  `json:"updatedAt"`
}

type membershipGroup struct {
	ID    uuid.UUID `json:"id"`
	Name  string    `json:"name"`
	Slug  string    `json:"slug"`
	OrgID uuid.UUID `json:"orgId"`
}

type groupMembership struct {
	ID        uuid.UUID        `json:"id"`
	GroupID   uuid.UUID        `json:"groupId"`
	Group     membershipGroup  `json:"group"`
	Roles     []membershipRole `json:"roles"`
	CreatedAt time.Time        `json:"createdAt"`
	UpdatedAt time.Time        `json:"updatedAt"`
}

type listGroupsRes struct {
	GroupMemberships []groupMembership `json:"groupMemberships"`
}

type groupRes struct {
	GroupMembership groupMembership `json:"groupMembership"`
}

type groupReq struct {
	GroupID string `path:"groupId" validate:"uuid"`
}

type userReq struct {
	UserID string `path:"userId" validate:"uuid"`
}

type identityReq struct {
	IdentityID string `path:"identityId" validate:"uuid"`
}

func toGroupMembership(m *groupmodels.ProjectMembership) groupMembership {
	wire := groupMembership{
		ID: m.ID, GroupID: m.Group.ID, CreatedAt: m.CreatedAt, UpdatedAt: m.UpdatedAt,
		Group: membershipGroup{ID: m.Group.ID, Name: m.Group.Name, Slug: m.Group.Slug, OrgID: m.Group.OwnerOrgID},
		Roles: make([]membershipRole, len(m.Roles)),
	}
	for i, role := range m.Roles {
		wire.Roles[i] = membershipRole{
			ID: role.ID, Role: role.Role, CustomRoleName: role.CustomRoleName, CustomRoleSlug: role.CustomRoleSlug,
			IsTemporary: role.IsTemporary, TemporaryMode: role.TemporaryMode, TemporaryRange: role.TemporaryRange,
			TemporaryAccessStartTime: role.TemporaryAccessStartTime, TemporaryAccessEndTime: role.TemporaryAccessEndTime,
			CreatedAt: role.CreatedAt, UpdatedAt: role.UpdatedAt,
		}
	}
	return wire
}

func (h *Handler) membershipWriteNotPorted(ctx context.Context) error {
	if _, _, err := h.project(ctx); err != nil {
		return err
	}
	return h.svc.MembershipWriteNotPorted()
}

func registerNotPorted[Req any](h *Handler, r *route.Router, method, path, operationID string, limit route.RateLimit, authModes route.AuthSpec) {
	route.Register(r, route.Route[Req, route.Empty]{
		Method: method, Path: path, OperationID: operationID, RateLimit: limit, Auth: authModes,
		Handler: func(ctx context.Context, _ *Req) (*route.Empty, error) {
			return nil, h.membershipWriteNotPorted(ctx)
		},
	})
}

func (h *Handler) registerMembers(r *route.Router) {
	readAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	userOnlyReadAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	writeAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[route.Empty, listGroupsRes]{
		Method: http.MethodGet, Path: "/access/groups", OperationID: "listCertManagerGroups",
		RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, _ *route.Empty) (*listGroupsRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			memberships, err := h.svc.ListGroups(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			out := &listGroupsRes{GroupMemberships: make([]groupMembership, 0, len(memberships))}
			for i := range memberships {
				out.GroupMemberships = append(out.GroupMemberships, toGroupMembership(&memberships[i]))
			}
			return out, nil
		},
	})
	route.Register(r, route.Route[groupReq, groupRes]{
		Method: http.MethodGet, Path: "/access/groups/{groupId}", OperationID: "getCertManagerGroup",
		RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *groupReq) (*groupRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			membership, err := h.svc.GetGroup(ctx, actor, projectID, req.GroupID)
			if err != nil {
				return nil, err
			}
			return &groupRes{GroupMembership: toGroupMembership(membership)}, nil
		},
	})

	registerNotPorted[groupReq](h, r, http.MethodPost, "/access/groups/{groupId}", "addCertManagerGroup", route.WriteLimit, writeAuth)
	registerNotPorted[groupReq](h, r, http.MethodPatch, "/access/groups/{groupId}", "updateCertManagerGroup", route.WriteLimit, writeAuth)
	registerNotPorted[groupReq](h, r, http.MethodDelete, "/access/groups/{groupId}", "removeCertManagerGroup", route.WriteLimit, writeAuth)

	registerNotPorted[route.Empty](h, r, http.MethodGet, "/access/available-users", "listAvailableCertManagerUsers", route.ReadLimit, userOnlyReadAuth)
	registerNotPorted[route.Empty](h, r, http.MethodGet, "/access/users", "listCertManagerUsers", route.ReadLimit, readAuth)
	registerNotPorted[userReq](h, r, http.MethodGet, "/access/users/{userId}", "getCertManagerUser", route.ReadLimit, readAuth)
	registerNotPorted[route.Empty](h, r, http.MethodPost, "/access/users", "inviteCertManagerUsers", route.WriteLimit, writeAuth)
	registerNotPorted[userReq](h, r, http.MethodPatch, "/access/users/{userId}", "updateCertManagerUser", route.WriteLimit, writeAuth)
	registerNotPorted[route.Empty](h, r, http.MethodDelete, "/access/users", "removeCertManagerUsers", route.WriteLimit, writeAuth)
	registerNotPorted[userReq](h, r, http.MethodDelete, "/access/users/{userId}", "removeCertManagerUser", route.WriteLimit, writeAuth)

	registerNotPorted[route.Empty](h, r, http.MethodGet, "/access/identities", "listCertManagerIdentities", route.ReadLimit, readAuth)
	registerNotPorted[route.Empty](h, r, http.MethodGet, "/access/available-identities", "listAvailableCertManagerIdentities", route.ReadLimit, userOnlyReadAuth)
	registerNotPorted[identityReq](h, r, http.MethodGet, "/access/identities/{identityId}", "getCertManagerIdentity", route.ReadLimit, readAuth)
	registerNotPorted[identityReq](h, r, http.MethodPost, "/access/identities/{identityId}", "addCertManagerIdentity", route.WriteLimit, writeAuth)
	registerNotPorted[identityReq](h, r, http.MethodPatch, "/access/identities/{identityId}", "updateCertManagerIdentity", route.WriteLimit, writeAuth)
	registerNotPorted[identityReq](h, r, http.MethodDelete, "/access/identities/{identityId}", "removeCertManagerIdentity", route.WriteLimit, writeAuth)
}
