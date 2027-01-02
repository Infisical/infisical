package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identitylisting/models"
	"github.com/infisical/api/internal/domain/platform/identitylisting/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/searchresource"
	"github.com/infisical/api/internal/platform/validate"
)

type Handler struct{ svc *service.Service }

func New(svc *service.Service) *Handler { return &Handler{svc: svc} }

var authModes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

type customRole struct {
	ID          uuid.UUID       `json:"id"`
	Name        string          `json:"name"`
	Slug        string          `json:"slug"`
	Permissions json.RawMessage `json:"permissions"`
	Description *string         `json:"description"`
}

type metadata struct {
	ID    string `json:"id"`
	Key   string `json:"key"`
	Value string `json:"value"`
}

type orgIdentity struct {
	Name                     string    `json:"name"`
	ID                       uuid.UUID `json:"id"`
	HasDeleteProtection      *bool     `json:"hasDeleteProtection,omitempty"`
	IsDisabled               *bool     `json:"isDisabled,omitempty"`
	OrgID                    *string   `json:"orgId,omitempty"`
	AuthMethods              []string  `json:"authMethods"`
	ActiveLockoutAuthMethods *[]string `json:"activeLockoutAuthMethods,omitempty"`
}

type orgMembership struct {
	ID                  uuid.UUID   `json:"id"`
	Role                string      `json:"role"`
	RoleID              *uuid.UUID  `json:"roleId"`
	OrgID               uuid.UUID   `json:"orgId"`
	CreatedAt           time.Time   `json:"createdAt"`
	UpdatedAt           time.Time   `json:"updatedAt"`
	IdentityID          uuid.UUID   `json:"identityId"`
	LastLoginAuthMethod *string     `json:"lastLoginAuthMethod"`
	LastLoginTime       *time.Time  `json:"lastLoginTime"`
	Metadata            *[]metadata `json:"metadata,omitempty"`
	CustomRole          *customRole `json:"customRole,omitempty"`
	Identity            orgIdentity `json:"identity"`
}

// identityFields picks what each v1 route shows of the identity; the TS response schemas differ.
type identityFields struct{ flags, orgID, lockouts, metadata bool }

func nonNil(values []string) []string {
	if values == nil {
		return []string{}
	}
	return values
}

func toOrgMembership(m service.OrgMembership, fields identityFields) orgMembership {
	out := orgMembership{ID: m.Membership.ID, Role: m.Role.Role, RoleID: m.Role.CustomRoleID, OrgID: m.Membership.OrgID,
		CreatedAt: m.Membership.CreatedAt, UpdatedAt: m.Membership.UpdatedAt, IdentityID: m.Identity.ID,
		LastLoginAuthMethod: m.Membership.LastLoginAuthMethod, LastLoginTime: m.Membership.LastLoginTime,
		Identity: orgIdentity{Name: m.Identity.Name, ID: m.Identity.ID, AuthMethods: nonNil(m.Methods)}}
	if m.Role.CustomRoleID != nil {
		out.CustomRole = &customRole{ID: *m.Role.CustomRoleID, Name: deref(m.Role.CustomRoleName), Slug: deref(m.Role.CustomRoleSlug),
			Permissions: permissions(m.Role.CustomRolePermissions), Description: m.Role.CustomRoleDescription}
	}
	if fields.flags {
		out.Identity.HasDeleteProtection, out.Identity.IsDisabled = &m.Identity.DeleteProtected, &m.Identity.Disabled
	}
	if fields.orgID {
		orgID := m.Identity.OrgID.String()
		out.Identity.OrgID = &orgID
	}
	if fields.lockouts {
		locked := nonNil(m.Locked)
		out.Identity.ActiveLockoutAuthMethods = &locked
	}
	if fields.metadata {
		list := make([]metadata, 0, len(m.Metadata))
		for _, md := range m.Metadata {
			list = append(list, metadata{ID: md.ID, Key: md.Key, Value: md.Value})
		}
		out.Metadata = &list
	}
	return out
}

func toOrgMemberships(docs []service.OrgMembership, fields identityFields) []orgMembership {
	out := make([]orgMembership, 0, len(docs))
	for _, d := range docs {
		out = append(out, toOrgMembership(d, fields))
	}
	return out
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func permissions(raw []byte) json.RawMessage {
	if len(raw) == 0 {
		return json.RawMessage("null")
	}
	return raw
}

// searchText is the characters a search term may hold. Identity names are not held to it; the
// forward slash stays so searches that already use it still run.
var (
	searchCharacters = []validate.CharacterType{validate.AlphaNumeric, validate.Spaces, validate.Underscore,
		validate.Hyphen, validate.ForwardSlash}
	isSearchText = validate.Characters(searchCharacters...)
	v1Search     = searchresource.Schema{"name": {"$eq", "$contains", "$in"}, "role": {"$eq", "$in"}}
	v2Search     = searchresource.Schema{"name": {"$eq", "$contains", "$in"}, "role": {"$eq", "$contains", "$in"}}
)

const maxSearchTerm = 255

func checkAttributes(attributes []searchresource.Attribute, path []any) []errutil.Issue {
	var issues []errutil.Issue
	for _, a := range attributes {
		label := "Name"
		if a.Name == "role" {
			label = "Role"
		}
		for _, operand := range a.Condition.Operands() {
			at := append(append(append([]any{}, path...), a.Name), operand.Path...)
			field := label
			if len(operand.Path) > 0 {
				field += " " + operand.Path[0].(string)
			}
			if len([]rune(operand.Value)) > maxSearchTerm {
				issues = append(issues, errutil.TooBig(errutil.SizeString, maxSearchTerm, "", at...))
			}
			if !isSearchText(operand.Value) {
				issues = append(issues, errutil.Custom(validate.CharactersMessage(field, searchCharacters...), at...))
			}
		}
	}
	return issues
}

// checkSearch strips what the schema does not accept and refuses terms outside the search characters.
func checkSearch(filter *searchresource.Filter, schema searchresource.Schema) error {
	if filter == nil {
		return nil
	}
	*filter = schema.Keep(*filter)
	issues := checkAttributes(filter.Attributes, []any{"body", "search"})
	for i, alternative := range filter.Or {
		issues = append(issues, checkAttributes(alternative.Attributes, []any{"body", "search", "$or", i})...)
	}
	if len(issues) > 0 {
		return errutil.Issues(issues...)
	}
	return nil
}

func filterOf(f *searchresource.Filter) searchresource.Filter {
	if f == nil {
		return searchresource.Filter{}
	}
	return *f
}

func pageOf(orderBy *string, direction *string, limit, offset int) service.Page {
	page := service.Page{Limit: limit, Offset: offset, OrderBy: service.OrderByName}
	if orderBy != nil {
		page.OrderBy = service.OrderBy(*orderBy)
	}
	page.Descending = direction != nil && *direction == "desc"
	return page
}

// Register mounts the v1 routes under /api/v1/identities.
func (h *Handler) Register(r *route.Router) {
	type getReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to get details."`
	}
	type getRes struct {
		Identity orgMembership `json:"identity"`
	}
	route.Register(r, route.Route[getReq, getRes]{
		Method: http.MethodGet, Path: "/{identityId}", OperationID: "getMachineIdentityById", Tags: []string{"Identities"},
		Description: "Get a machine identity by id", RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *getReq) (*getRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			doc, err := h.svc.GetOrgMembership(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			return &getRes{Identity: toOrgMembership(*doc, identityFields{flags: true, orgID: true, lockouts: true, metadata: true})}, nil
		},
	})

	type listReq struct {
		OrgID string `query:"orgId" validate:"required" doc:"The ID of the organization to list identities."`
	}
	type listRes struct {
		Identities []orgMembership `json:"identities"`
		TotalCount int             `json:"totalCount"`
	}
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listMachineIdentities", Tags: []string{"Identities"},
		Description: "List machine identities", RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, orgID, err := actorAndOrg(ctx, req.OrgID)
			if err != nil {
				return nil, err
			}
			docs, total, err := h.svc.ListOrgMemberships(ctx, actor, orgID, "", service.Page{})
			if err != nil {
				return nil, err
			}
			return &listRes{Identities: toOrgMemberships(docs, identityFields{flags: true}), TotalCount: total}, nil
		},
	})

	type searchReq struct {
		Body struct {
			OrderBy        *string                `json:"orderBy" validate:"omitempty,oneof=name role" enum:"name,role" doc:"The column to order identities by."`
			OrderDirection *string                `json:"orderDirection" validate:"omitempty,oneof=asc desc" enum:"asc,desc" doc:"The direction identities will be sorted in."`
			Limit          *int                   `json:"limit" validate:"omitempty,max=100" doc:"The number of identities to return."`
			Offset         *int                   `json:"offset" doc:"The offset to start from."`
			Search         *searchresource.Filter `json:"search" doc:"The filter to apply to the search."`
		}
	}
	route.Register(r, route.Route[searchReq, listRes]{
		Method: http.MethodPost, Path: "/search", OperationID: "searchMachineIdentities", Tags: []string{"Identities"},
		Description: "Search machine identities", RateLimit: route.ReadLimit, Auth: authModes,
		Validate: func(_ context.Context, req *searchReq) error { return checkSearch(req.Body.Search, v1Search) },
		Handler: func(ctx context.Context, req *searchReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			page := pageOf(req.Body.OrderBy, req.Body.OrderDirection, intOr(req.Body.Limit, 50), intOr(req.Body.Offset, 0))
			docs, total, err := h.svc.SearchOrgMemberships(ctx, actor, filterOf(req.Body.Search), page)
			if err != nil {
				return nil, err
			}
			return &listRes{Identities: toOrgMemberships(docs, identityFields{flags: true, orgID: true, lockouts: true}), TotalCount: total}, nil
		},
	})

	h.registerProjectMemberships(r)
}

func intOr(value *int, fallback int) int {
	if value == nil {
		return fallback
	}
	return *value
}

func actorAndOrg(ctx context.Context, rawOrgID string) (*auth.Identity, uuid.UUID, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, uuid.Nil, err
	}
	orgID, err := uuid.Parse(rawOrgID)
	if err != nil {
		return nil, uuid.Nil, errutil.Forbidden("Your token is scoped to organization with ID %s, but this resource belongs to a different organization.", actor.OrgID)
	}
	return actor, orgID, nil
}

type projectRole struct {
	ID                       uuid.UUID  `json:"id"`
	Role                     string     `json:"role"`
	CustomRoleID             *uuid.UUID `json:"customRoleId"`
	CustomRoleName           *string    `json:"customRoleName"`
	CustomRoleSlug           *string    `json:"customRoleSlug"`
	CustomRoleDescription    **string   `json:"customRoleDescription,omitempty"`
	IsTemporary              bool       `json:"isTemporary"`
	TemporaryMode            *string    `json:"temporaryMode"`
	TemporaryRange           *string    `json:"temporaryRange"`
	TemporaryAccessStartTime *time.Time `json:"temporaryAccessStartTime"`
	TemporaryAccessEndTime   *time.Time `json:"temporaryAccessEndTime"`
}

func toRoles(roles []models.Role, withDescription bool) []projectRole {
	out := make([]projectRole, 0, len(roles))
	for _, r := range roles {
		role := projectRole{ID: r.ID, Role: r.Role, CustomRoleID: r.CustomRoleID, CustomRoleName: r.CustomRoleName,
			CustomRoleSlug: r.CustomRoleSlug, IsTemporary: r.IsTemporary, TemporaryMode: r.TemporaryMode,
			TemporaryRange: r.TemporaryRange, TemporaryAccessStartTime: r.TemporaryAccessStartTime,
			TemporaryAccessEndTime: r.TemporaryAccessEndTime}
		if withDescription {
			description := r.CustomRoleDescription
			role.CustomRoleDescription = &description
		}
		out = append(out, role)
	}
	return out
}

func (h *Handler) registerProjectMemberships(r *route.Router) {
	type req struct {
		IdentityID         string  `path:"identityId" doc:"The ID of the machine identity."`
		Limit              *int    `query:"limit" validate:"omitempty,min=1,max=100" doc:"The number of project memberships to return."`
		Offset             int     `query:"offset" default:"0" validate:"min=0" doc:"The offset to start from."`
		Search             *string `query:"search" validate:"omitempty,max=255" doc:"Filter project memberships by project name."`
		OrderDirection     string  `query:"orderDirection" default:"asc" validate:"oneof=asc desc" enum:"asc,desc" doc:"The direction to order project memberships by project name."`
		ExcludeProjectType *string `query:"excludeProjectType" validate:"omitempty,oneof=secret-manager cert-manager kms secret-scanning pam agent-vault infra-management" enum:"secret-manager,cert-manager,kms,secret-scanning,pam,agent-vault,infra-management" doc:"Leave out memberships of projects of this type."`
	}
	type identity struct {
		Name                string    `json:"name"`
		ID                  uuid.UUID `json:"id"`
		HasDeleteProtection bool      `json:"hasDeleteProtection"`
		IsDisabled          bool      `json:"isDisabled"`
		AuthMethods         []string  `json:"authMethods"`
	}
	type project struct {
		Name string `json:"name"`
		ID   string `json:"id"`
		Type string `json:"type"`
	}
	type membership struct {
		ID         uuid.UUID     `json:"id"`
		IdentityID uuid.UUID     `json:"identityId"`
		CreatedAt  time.Time     `json:"createdAt"`
		UpdatedAt  time.Time     `json:"updatedAt"`
		Roles      []projectRole `json:"roles"`
		Identity   identity      `json:"identity"`
		Project    project       `json:"project"`
	}
	type res struct {
		TotalCount          int          `json:"totalCount"`
		IdentityMemberships []membership `json:"identityMemberships"`
	}
	route.Register(r, route.Route[req, res]{
		Method: http.MethodGet, Path: "/{identityId}/identity-memberships", OperationID: "getMachineIdentityMemberships",
		Description: "List project memberships that machine identity with id is part of", RateLimit: route.ReadLimit,
		Auth: authModes,
		Handler: func(ctx context.Context, in *req) (*res, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			filter := service.ProjectMembershipFilter{ExcludeProjectType: in.ExcludeProjectType}
			if in.Search != nil {
				filter.Search = *in.Search
			}
			page := service.Page{Limit: intOr(in.Limit, 0), Offset: in.Offset, Descending: in.OrderDirection == "desc"}
			docs, total, err := h.svc.ListProjectMemberships(ctx, actor, in.IdentityID, filter, page)
			if err != nil {
				return nil, err
			}
			out := &res{TotalCount: total, IdentityMemberships: make([]membership, 0, len(docs))}
			for _, d := range docs {
				out.IdentityMemberships = append(out.IdentityMemberships, membership{ID: d.Membership.ID,
					IdentityID: d.Identity.ID, CreatedAt: d.Membership.CreatedAt, UpdatedAt: d.Membership.UpdatedAt,
					Roles: toRoles(d.Membership.Roles, false),
					Identity: identity{Name: d.Identity.Name, ID: d.Identity.ID, HasDeleteProtection: d.Identity.DeleteProtected,
						IsDisabled: d.Identity.Disabled, AuthMethods: nonNil(d.Methods)},
					Project: project{Name: d.Project.Name(), ID: d.Project.ID(), Type: string(d.Project.Type())}})
			}
			return out, nil
		},
	})
}
