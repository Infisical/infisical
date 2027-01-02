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
	"github.com/infisical/api/internal/platform/searchresource"
)

type scopedProject struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
	Type string `json:"type"`
}

type scopedIdentity struct {
	Name                     string    `json:"name"`
	ID                       uuid.UUID `json:"id"`
	HasDeleteProtection      bool      `json:"hasDeleteProtection"`
	IsDisabled               bool      `json:"isDisabled"`
	OrgID                    uuid.UUID `json:"orgId"`
	AuthMethods              []string  `json:"authMethods"`
	ActiveLockoutAuthMethods []string  `json:"activeLockoutAuthMethods"`
}

type scopedMembership struct {
	ID                  uuid.UUID      `json:"id"`
	IdentityID          uuid.UUID      `json:"identityId"`
	Scope               models.Scope   `json:"scope"`
	OrgID               uuid.UUID      `json:"orgId"`
	ProjectID           *string        `json:"projectId"`
	Project             *scopedProject `json:"project"`
	CreatedAt           time.Time      `json:"createdAt"`
	UpdatedAt           time.Time      `json:"updatedAt"`
	LastLoginAuthMethod *string        `json:"lastLoginAuthMethod"`
	LastLoginTime       *time.Time     `json:"lastLoginTime"`
	Roles               []projectRole  `json:"roles"`
	Identity            scopedIdentity `json:"identity"`
}

func toScopedMembership(d service.ScopedMembership) scopedMembership {
	out := scopedMembership{ID: d.Membership.ID, IdentityID: d.Identity.ID, Scope: d.Membership.Scope,
		OrgID: d.Membership.OrgID, ProjectID: d.Membership.ProjectID, CreatedAt: d.Membership.CreatedAt,
		UpdatedAt: d.Membership.UpdatedAt, LastLoginAuthMethod: d.Membership.LastLoginAuthMethod,
		LastLoginTime: d.Membership.LastLoginTime, Roles: toRoles(d.Membership.Roles, true),
		Identity: scopedIdentity{Name: d.Identity.Name, ID: d.Identity.ID, HasDeleteProtection: d.Identity.DeleteProtected,
			IsDisabled: d.Identity.Disabled, OrgID: d.Identity.OrgID, AuthMethods: nonNil(d.Methods),
			ActiveLockoutAuthMethods: nonNil(d.Locked)}}
	if d.LastLogin != nil {
		if out.LastLoginTime == nil {
			out.LastLoginTime = &d.LastLogin.Time
		}
		if out.LastLoginAuthMethod == nil {
			out.LastLoginAuthMethod = d.LastLogin.AuthMethod
		}
	}
	if d.Project != nil {
		out.Project = &scopedProject{ID: d.Project.ID(), Name: d.Project.Name(), Slug: d.Project.Slug(), Type: string(d.Project.Type())}
	}
	return out
}

func scopesOf(scopes []string) []models.Scope {
	out := make([]models.Scope, 0, len(scopes))
	for _, s := range scopes {
		out = append(out, models.Scope(s))
	}
	return out
}

// RegisterV2 mounts the scoped search under /api/v2/identities.
func (h *Handler) RegisterV2(r *route.Router) {
	type searchReq struct {
		Body struct {
			Scope          []string               `json:"scope" validate:"omitempty,min=1,dive,oneof=organization project" doc:"The scopes to search identities in."`
			OrderBy        *string                `json:"orderBy" validate:"omitempty,oneof=name role lastLogin" enum:"name,role,lastLogin" doc:"The column to order identities by."`
			OrderDirection *string                `json:"orderDirection" validate:"omitempty,oneof=asc desc" enum:"asc,desc" doc:"The direction identities will be sorted in."`
			Limit          *int                   `json:"limit" validate:"omitempty,min=1,max=100" doc:"The number of identities to return."`
			Offset         *int                   `json:"offset" validate:"omitempty,min=0" doc:"The offset to start from."`
			Search         *searchresource.Filter `json:"search" doc:"The filter to apply to the search."`
		}
	}
	type searchRes struct {
		Identities []scopedMembership `json:"identities"`
		TotalCount int                `json:"totalCount"`
	}
	route.Register(r, route.Route[searchReq, searchRes]{
		Method: http.MethodPost, Path: "/search", OperationID: "searchMachineIdentitiesV2", Tags: []string{"Identities"},
		Description: "Search machine identities across organization and/or project scopes. Returns identities the caller has access to, each annotated with all roles assigned to that membership.",
		RateLimit:   route.ReadLimit, Auth: authModes,
		Validate: func(_ context.Context, req *searchReq) error { return checkSearch(req.Body.Search, v2Search) },
		Handler: func(ctx context.Context, req *searchReq) (*searchRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			scopes := []models.Scope{models.ScopeOrganization}
			if req.Body.Scope != nil {
				scopes = scopesOf(req.Body.Scope)
			}
			page := pageOf(req.Body.OrderBy, req.Body.OrderDirection, intOr(req.Body.Limit, 50), intOr(req.Body.Offset, 0))
			docs, total, err := h.svc.SearchScoped(ctx, actor, scopes, filterOf(req.Body.Search), page)
			if err != nil {
				return nil, err
			}
			out := &searchRes{Identities: make([]scopedMembership, 0, len(docs)), TotalCount: total}
			for _, d := range docs {
				out.Identities = append(out.Identities, toScopedMembership(d))
			}
			return out, nil
		},
	})

	type countReq struct {
		Body struct {
			Scope  []string               `json:"scope" validate:"omitempty,min=1,dive,oneof=organization project" doc:"The scopes to count identities in."`
			Search *searchresource.Filter `json:"search" doc:"The filter to apply to the count."`
		}
	}
	type counts struct {
		Organization *int `json:"organization,omitempty"`
		Project      *int `json:"project,omitempty"`
	}
	type countRes struct {
		Counts counts `json:"counts"`
	}
	route.Register(r, route.Route[countReq, countRes]{
		Method: http.MethodPost, Path: "/search/count", OperationID: "countMachineIdentitiesV2", Tags: []string{"Identities"},
		Description: "Return per-scope counts of machine identities matching the given search filter. The response contains a count for every scope passed in the request body (zero when the caller has no access to that scope).",
		RateLimit:   route.ReadLimit, Auth: authModes,
		Validate: func(_ context.Context, req *countReq) error { return checkSearch(req.Body.Search, v2Search) },
		Handler: func(ctx context.Context, req *countReq) (*countRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			scopes := []models.Scope{models.ScopeOrganization, models.ScopeProject}
			if req.Body.Scope != nil {
				scopes = scopesOf(req.Body.Scope)
			}
			found, err := h.svc.CountScoped(ctx, actor, scopes, filterOf(req.Body.Search))
			if err != nil {
				return nil, err
			}
			return &countRes{Counts: counts{Organization: found.Organization, Project: found.Project}}, nil
		},
	})
}

// RegisterOrg mounts the org's identity memberships under /api/v2/organizations.
func (h *Handler) RegisterOrg(r *route.Router) {
	type req struct {
		OrgID          string  `path:"orgId" doc:"The ID of the organization to get identity memberships from."`
		Offset         int     `query:"offset" default:"0" validate:"min=0" doc:"The offset to start from. If you enter 10, it will start from the 10th identity membership."`
		Limit          int     `query:"limit" default:"100" validate:"min=1,max=20000" doc:"The number of identity memberships to return."`
		OrderBy        string  `query:"orderBy" default:"name" validate:"oneof=name role" enum:"name,role" doc:"The column to order identities by."`
		OrderDirection string  `query:"orderDirection" default:"asc" validate:"oneof=asc desc" enum:"asc,desc" doc:"The direction identities will be sorted in."`
		Search         *string `query:"search" doc:"The text string that identity membership names will be filtered by."`
	}
	type res struct {
		IdentityMemberships []orgMembership `json:"identityMemberships"`
		TotalCount          int             `json:"totalCount"`
	}
	route.Register(r, route.Route[req, res]{
		Method: http.MethodGet, Path: "/{orgId}/identity-memberships", OperationID: "listOrgIdentityMemberships",
		Tags: []string{"Organizations"}, Description: "Return organization identity memberships",
		RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, in *req) (*res, error) {
			actor, orgID, err := actorAndOrg(ctx, strings.TrimSpace(in.OrgID))
			if err != nil {
				return nil, err
			}
			search := ""
			if in.Search != nil {
				search = strings.TrimSpace(*in.Search)
			}
			page := service.Page{Limit: in.Limit, Offset: in.Offset, Descending: in.OrderDirection == "desc"}
			docs, total, err := h.svc.ListOrgMemberships(ctx, actor, orgID, search, page)
			if err != nil {
				return nil, err
			}
			return &res{IdentityMemberships: toOrgMemberships(docs, identityFields{orgID: true}), TotalCount: total}, nil
		},
	})
}
