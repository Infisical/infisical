package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identitylisting/models"
	"github.com/infisical/api/internal/domain/platform/identitylisting/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type orgIdentityRole struct {
	ID                       uuid.UUID  `json:"id"`
	Role                     string     `json:"role"`
	CustomRoleName           *string    `json:"customRoleName"`
	CustomRoleSlug           *string    `json:"customRoleSlug"`
	IsTemporary              bool       `json:"isTemporary"`
	TemporaryMode            *string    `json:"temporaryMode"`
	TemporaryRange           *string    `json:"temporaryRange"`
	TemporaryAccessStartTime *time.Time `json:"temporaryAccessStartTime"`
	TemporaryAccessEndTime   *time.Time `json:"temporaryAccessEndTime"`
}

type orgIdentityMemberIdentity struct {
	Name                     string    `json:"name"`
	ID                       uuid.UUID `json:"id"`
	ProjectID                *string   `json:"projectId"`
	OrgID                    uuid.UUID `json:"orgId"`
	AuthMethods              []string  `json:"authMethods"`
	ActiveLockoutAuthMethods []string  `json:"activeLockoutAuthMethods"`
}

type orgIdentityMembership struct {
	ID        uuid.UUID                 `json:"id"`
	CreatedAt time.Time                 `json:"createdAt"`
	UpdatedAt time.Time                 `json:"updatedAt"`
	Roles     []orgIdentityRole         `json:"roles"`
	Identity  orgIdentityMemberIdentity `json:"identity"`
}

func toOrgIdentityRoles(roles []models.Role) []orgIdentityRole {
	out := make([]orgIdentityRole, 0, len(roles))
	for _, r := range roles {
		out = append(out, orgIdentityRole{ID: r.ID, Role: r.Role, CustomRoleName: r.CustomRoleName, CustomRoleSlug: r.CustomRoleSlug,
			IsTemporary: r.IsTemporary, TemporaryMode: r.TemporaryMode, TemporaryRange: r.TemporaryRange,
			TemporaryAccessStartTime: r.TemporaryAccessStartTime, TemporaryAccessEndTime: r.TemporaryAccessEndTime})
	}
	return out
}

func toOrgIdentityMembership(m service.OrgMembership) orgIdentityMembership {
	return orgIdentityMembership{ID: m.Membership.ID, CreatedAt: m.Membership.CreatedAt, UpdatedAt: m.Membership.UpdatedAt,
		Roles: toOrgIdentityRoles(m.Membership.Roles),
		Identity: orgIdentityMemberIdentity{Name: m.Identity.Name, ID: m.Identity.ID, ProjectID: m.Identity.ProjectID,
			OrgID: m.Identity.OrgID, AuthMethods: nonNil(m.Methods), ActiveLockoutAuthMethods: nonNil(m.Locked)}}
}

// RegisterOrgIdentityMemberships mounts the reads under /api/v1/organization.
func (h *Handler) RegisterOrgIdentityMemberships(r *route.Router) {
	type listReq struct {
		Offset       int     `query:"offset" default:"0" validate:"min=0" doc:"The offset to start from. If you enter 10, it will start from the 10th identity membership."`
		Limit        int     `query:"limit" default:"20" validate:"min=1,max=100" doc:"The number of identity memberships to return."`
		IdentityName *string `query:"identityName" validate:"omitempty,max=255" doc:"The text that machine identity names are filtered by."`
		Roles        *string `query:"roles" validate:"omitempty,max=1000" doc:"The role slugs to filter identity memberships by."`
	}
	type listRes struct {
		IdentityMemberships []orgIdentityMembership `json:"identityMemberships"`
		TotalCount          int                     `json:"totalCount"`
	}
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/identity-memberships", OperationID: "listOrganizationIdentityMemberships",
		Tags: []string{"Organization Identity Membership"}, RateLimit: route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Description: "List the machine identities in the organization the token is scoped to, with their roles.",
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			var name string
			if req.IdentityName != nil {
				name = strings.TrimSpace(*req.IdentityName)
			}
			var roles []string
			if req.Roles != nil {
				for _, role := range strings.Split(strings.TrimSpace(*req.Roles), ",") {
					roles = append(roles, strings.TrimSpace(role))
				}
			}
			docs, total, err := h.svc.PageOrgIdentityMemberships(ctx, actor, name, roles, service.Page{Limit: req.Limit, Offset: req.Offset})
			if err != nil {
				return nil, err
			}
			out := make([]orgIdentityMembership, 0, len(docs))
			for _, d := range docs {
				out = append(out, toOrgIdentityMembership(d))
			}
			return &listRes{IdentityMemberships: out, TotalCount: total}, nil
		},
	})

	type getReq struct {
		IdentityID string `path:"identityId" validate:"uuid" doc:"The ID of the machine identity to get the membership for."`
	}
	type getRes struct {
		IdentityMembership orgIdentityMembership `json:"identityMembership"`
	}
	route.Register(r, route.Route[getReq, getRes]{
		Method: http.MethodGet, Path: "/identity-memberships/{identityId}", OperationID: "getOrganizationIdentityMembershipById",
		Tags: []string{"Organization Identity Membership"}, RateLimit: route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Description: "Get a machine identity's membership in the organization the token is scoped to, with its roles.",
		Handler: func(ctx context.Context, req *getReq) (*getRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			doc, err := h.svc.GetOrgIdentityMembership(ctx, actor, uuid.MustParse(req.IdentityID))
			if err != nil {
				return nil, err
			}
			return &getRes{IdentityMembership: toOrgIdentityMembership(*doc)}, nil
		},
	})
}
