package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

var identityTags = []string{"Project Identities"}

const legacyIdentityPath = "/{projectId}/identity-memberships/{identityId}"

type identityReq struct {
	ProjectID  string `path:"projectId"`
	IdentityID string `path:"identityId"`
}
type identityListReq struct {
	ProjectID string `path:"projectId"`
	Offset    int    `query:"offset" default:"0" validate:"min=0"`
	Limit     *int   `query:"limit" validate:"omitempty,min=1,max=20000"`
	OrderBy   string `query:"orderBy" default:"name" validate:"oneof=name"`
	Direction string `query:"orderDirection" default:"asc" validate:"oneof=asc desc"`
	Search    string `query:"search"`
}
type identityByMembershipReq struct {
	MembershipID string `path:"identityMembershipId"`
}

type identityRole struct {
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
type identityShort struct {
	ID          uuid.UUID `json:"id"`
	Name        string    `json:"name"`
	AuthMethods []string  `json:"authMethods"`
}
type identityFull struct {
	identityShort
	OrgID     uuid.UUID `json:"orgId"`
	ProjectID *string   `json:"projectId"`
}
type identityMembershipBase struct {
	ID         uuid.UUID      `json:"id"`
	IdentityID uuid.UUID      `json:"identityId"`
	CreatedAt  time.Time      `json:"createdAt"`
	UpdatedAt  time.Time      `json:"updatedAt"`
	Roles      []identityRole `json:"roles"`
	Project    struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"project"`
}
type identityShortMembership struct {
	identityMembershipBase
	Identity identityShort `json:"identity"`
}
type identityFullMembership struct {
	identityMembershipBase
	Identity identityFull `json:"identity"`
}
type identityDetails struct {
	identityFullMembership
	LastLoginAuthMethod *string    `json:"lastLoginAuthMethod"`
	LastLoginTime       *time.Time `json:"lastLoginTime"`
}
type identityShortRes struct {
	IdentityMembership identityShortMembership `json:"identityMembership"`
}
type identityDetailsRes struct {
	IdentityMembership identityDetails `json:"identityMembership"`
}
type identityListV1Res struct {
	IdentityMemberships []identityFullMembership `json:"identityMemberships"`
	TotalCount          int                      `json:"totalCount"`
}
type identityListV2Res struct {
	IdentityMemberships []identityShortMembership `json:"identityMemberships"`
	TotalCount          int                       `json:"totalCount"`
}

func toIdentityShort(m *models.IdentityMembership) identityShortMembership {
	out := identityShortMembership{Identity: identityShort{ID: m.Identity.ID, Name: m.Identity.Name, AuthMethods: m.Identity.AuthMethods}}
	out.ID, out.IdentityID, out.CreatedAt, out.UpdatedAt = m.Membership.ID, m.Identity.ID, m.Membership.CreatedAt, m.Membership.UpdatedAt
	out.Project.ID, out.Project.Name = m.Membership.Scope.ProjectID, m.ProjectName
	out.Roles = make([]identityRole, 0, len(m.Roles))
	for _, r := range m.Roles {
		role := identityRole{ID: r.ID, Role: r.Role, CustomRoleID: r.CustomRoleID, CustomRoleName: r.CustomName, CustomRoleSlug: r.CustomSlug,
			IsTemporary: r.IsTemporary, TemporaryAccessStartTime: r.TemporaryAccessStartTime, TemporaryAccessEndTime: r.TemporaryAccessEndTime}
		if r.IsTemporary {
			role.TemporaryMode, role.TemporaryRange = &r.TemporaryMode, &r.TemporaryRange
		}
		out.Roles = append(out.Roles, role)
	}
	return out
}
func toIdentityFull(m *models.IdentityMembership) identityFullMembership {
	short := toIdentityShort(m)
	return identityFullMembership{identityMembershipBase: short.identityMembershipBase, Identity: identityFull{
		identityShort: short.Identity, OrgID: m.Identity.OrgID, ProjectID: m.Identity.ProjectID}}
}

func (h *Handler) identityList(ctx context.Context, req *identityListReq) ([]models.IdentityMembership, int, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, 0, err
	}
	page := models.IdentityPage{Offset: req.Offset, Search: strings.TrimSpace(req.Search), Descending: req.Direction == "desc"}
	if req.Limit != nil {
		page.Limit = *req.Limit
	}
	return h.svc.ListIdentityMemberships(ctx, actor, strings.TrimSpace(req.ProjectID), page)
}
func (h *Handler) identityDetails(ctx context.Context, req *identityReq) (*models.IdentityMembership, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	return h.svc.IdentityMembershipByIdentity(ctx, actor, strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.IdentityID))
}

func (h *Handler) registerIdentityReads(r *route.Router, v1 bool) {
	const listing = "/{projectId}/identity-memberships"
	if v1 {
		route.Register(r, route.Route[identityListReq, identityListV1Res]{Method: http.MethodGet, Path: listing, RateLimit: route.ReadLimit, Auth: getAuth, Tags: identityTags, Description: "Return project identity memberships",
			Handler: func(ctx context.Context, req *identityListReq) (*identityListV1Res, error) {
				rows, n, err := h.identityList(ctx, req)
				if err != nil {
					return nil, err
				}
				out := &identityListV1Res{IdentityMemberships: make([]identityFullMembership, 0, len(rows)), TotalCount: n}
				for i := range rows {
					out.IdentityMemberships = append(out.IdentityMemberships, toIdentityFull(&rows[i]))
				}
				return out, nil
			}})
		route.Register(r, route.Route[identityReq, identityDetailsRes]{Method: http.MethodGet, Path: legacyIdentityPath, RateLimit: route.ReadLimit, Auth: getAuth, Tags: identityTags, Description: "Return project identity membership",
			Handler: func(ctx context.Context, req *identityReq) (*identityDetailsRes, error) {
				m, err := h.identityDetails(ctx, req)
				if err != nil {
					return nil, err
				}
				return &identityDetailsRes{IdentityMembership: identityDetails{identityFullMembership: toIdentityFull(m),
					LastLoginAuthMethod: m.Membership.LastLoginAuthMethod, LastLoginTime: m.Membership.LastLoginTime}}, nil
			}})
	} else {
		route.Register(r, route.Route[identityListReq, identityListV2Res]{Method: http.MethodGet, Path: listing, RateLimit: route.ReadLimit, Auth: getAuth, Tags: identityTags, Description: "Return project identity memberships",
			Handler: func(ctx context.Context, req *identityListReq) (*identityListV2Res, error) {
				rows, n, err := h.identityList(ctx, req)
				if err != nil {
					return nil, err
				}
				out := &identityListV2Res{IdentityMemberships: make([]identityShortMembership, 0, len(rows)), TotalCount: n}
				for i := range rows {
					out.IdentityMemberships = append(out.IdentityMemberships, toIdentityShort(&rows[i]))
				}
				return out, nil
			}})
		route.Register(r, route.Route[identityReq, identityShortRes]{Method: http.MethodGet, Path: legacyIdentityPath, RateLimit: route.ReadLimit, Auth: getAuth, Tags: identityTags, Description: "Return project identity membership",
			Handler: func(ctx context.Context, req *identityReq) (*identityShortRes, error) {
				m, err := h.identityDetails(ctx, req)
				if err != nil {
					return nil, err
				}
				return &identityShortRes{IdentityMembership: toIdentityShort(m)}, nil
			}})
	}
	route.Register(r, route.Route[identityByMembershipReq, identityShortRes]{Method: http.MethodGet, Path: "/identity-memberships/{identityMembershipId}", RateLimit: route.ReadLimit, Auth: getAuth, Tags: identityTags,
		Handler: func(ctx context.Context, req *identityByMembershipReq) (*identityShortRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			m, err := h.svc.IdentityMembershipByMembership(ctx, actor, strings.TrimSpace(req.MembershipID))
			if err != nil {
				return nil, err
			}
			return &identityShortRes{IdentityMembership: toIdentityShort(m)}, nil
		}})
}
