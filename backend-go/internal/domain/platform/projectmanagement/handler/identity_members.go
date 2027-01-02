package handler

import (
	"context"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type identityMemberRequest struct {
	ProjectID  string `path:"projectId"`
	IdentityID string `path:"identityId"`
}

type identityMemberByIDRequest struct {
	ID string `path:"identityMembershipId"`
}

type identityMemberRoleInput struct {
	Role                     *string `json:"role"`
	IsTemporary              bool    `json:"isTemporary"`
	TemporaryMode            *string `json:"temporaryMode,omitempty" enum:"relative"`
	TemporaryRange           *string `json:"temporaryRange,omitempty"`
	TemporaryAccessStartTime *string `json:"temporaryAccessStartTime,omitempty"`
}

type createIdentityMemberRequest struct {
	ProjectID  string `path:"projectId"`
	IdentityID string `path:"identityId"`
	Body       struct {
		Role  *string                   `json:"role,omitempty"`
		Roles []identityMemberRoleInput `json:"roles,omitempty"`
	}
}

type updateIdentityMemberRequest struct {
	ProjectID  string `path:"projectId"`
	IdentityID string `path:"identityId"`
	Body       struct {
		Roles []identityMemberRoleInput `json:"roles"`
	}
}

type identityMemberListRequest struct {
	ProjectID string  `path:"projectId"`
	Offset    int     `query:"offset" validate:"min=0"`
	Limit     *int    `query:"limit" validate:"omitempty,min=1,max=1000"`
	Search    string  `query:"identityName"`
	Roles     *string `query:"roles"`
}

type legacyIdentityMemberListRequest struct {
	ProjectID      string `path:"projectId"`
	Offset         int    `query:"offset" validate:"min=0"`
	Limit          *int   `query:"limit" validate:"omitempty,min=1,max=20000"`
	OrderBy        string `query:"orderBy" validate:"omitempty,oneof=name" enum:"name"`
	OrderDirection string `query:"orderDirection" validate:"omitempty,oneof=asc desc" enum:"asc,desc"`
	Search         string `query:"search"`
}

type availableIdentityMemberRequest struct {
	ProjectID string `path:"projectId"`
	Offset    int    `query:"offset" validate:"min=0"`
	Limit     *int   `query:"limit" validate:"omitempty,min=1,max=1000"`
	Name      string `query:"identityName"`
}

type identityMembershipRow struct {
	ID         uuid.UUID `json:"id"`
	ProjectID  string    `json:"projectId"`
	IdentityID string    `json:"identityId"`
	CreatedAt  timestamp `json:"createdAt"`
	UpdatedAt  timestamp `json:"updatedAt"`
}

type timestamp time.Time

func (t timestamp) MarshalJSON() ([]byte, error) {
	return []byte(strconv.Quote(time.Time(t).UTC().Format("2006-01-02T15:04:05.000Z"))), nil
}

type identityMembershipResponse struct {
	Membership identityMembershipRow `json:"identityMembership"`
}

type identityRoleFields struct {
	ID                       uuid.UUID  `json:"id"`
	Role                     string     `json:"role"`
	IsTemporary              bool       `json:"isTemporary"`
	TemporaryMode            *string    `json:"temporaryMode"`
	TemporaryRange           *string    `json:"temporaryRange"`
	TemporaryAccessStartTime *timestamp `json:"temporaryAccessStartTime"`
	TemporaryAccessEndTime   *timestamp `json:"temporaryAccessEndTime"`
}

type identityMemberRoleView struct {
	identityRoleFields
	CustomRoleID   **uuid.UUID `json:"customRoleId,omitempty"`
	CustomRoleName *string     `json:"customRoleName"`
	CustomRoleSlug *string     `json:"customRoleSlug"`
}

type legacyIdentityMemberUpdatedRole struct {
	identityRoleFields
	ProjectMembershipID uuid.UUID  `json:"projectMembershipId"`
	CustomRoleID        *uuid.UUID `json:"customRoleId"`
	CreatedAt           timestamp  `json:"createdAt"`
	UpdatedAt           timestamp  `json:"updatedAt"`
}

type legacyIdentityMemberUpdateResponse struct {
	Roles []legacyIdentityMemberUpdatedRole `json:"roles"`
}

type identityMemberName struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type identityMemberMetadata struct {
	ID    string `json:"id"`
	Key   string `json:"key"`
	Value string `json:"value"`
}

type identityMemberFactView struct {
	identityMemberName
	OrgID           *uuid.UUID                `json:"orgId,omitempty"`
	ProjectID       **string                  `json:"projectId,omitempty"`
	Disabled        *bool                     `json:"isDisabled,omitempty"`
	DeleteProtected *bool                     `json:"hasDeleteProtection,omitempty"`
	AuthMethods     []string                  `json:"authMethods"`
	LockedMethods   *[]string                 `json:"activeLockoutAuthMethods,omitempty"`
	Metadata        *[]identityMemberMetadata `json:"metadata,omitempty"`
}

type identityMemberView struct {
	ID                  uuid.UUID                `json:"id"`
	IdentityID          string                   `json:"identityId,omitempty"`
	CreatedAt           timestamp                `json:"createdAt"`
	UpdatedAt           timestamp                `json:"updatedAt"`
	Roles               []identityMemberRoleView `json:"roles"`
	LastLoginAuthMethod **string                 `json:"lastLoginAuthMethod,omitempty"`
	LastLoginTime       **timestamp              `json:"lastLoginTime,omitempty"`
	Identity            identityMemberFactView   `json:"identity"`
	Project             *identityMemberName      `json:"project,omitempty"`
}

type identityMemberResponse struct {
	Membership identityMemberView `json:"identityMembership"`
}

type identityMemberListResponse struct {
	Memberships []identityMemberView `json:"identityMemberships"`
	TotalCount  int                  `json:"totalCount"`
}

type availableIdentityMemberResponse struct {
	Identities []identityMemberName `json:"identities"`
}

const identityMemberPath = "/{projectId}/memberships/identities"
const legacyIdentityMemberPath = "/{projectId}/identity-memberships"

var identityMemberTags = []string{"Project Identity Membership"}
var legacyIdentityMemberTags = []string{"Project Identities"}

func identityMemberReadAuth() route.AuthSpec {
	return route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
}

func identityMemberWriteAuth() route.AuthSpec {
	return route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
}

func (h *Handler) RegisterIdentityMembers(r *route.Router) {
	path := identityMemberPath + "/{identityId}"
	h.registerIdentityMemberWrites(r, path, true)
	route.Register(r, route.Route[identityMemberRequest, identityMemberResponse]{
		Method: http.MethodGet, Path: path, OperationID: "getProjectIdentityMembershipById", Tags: identityMemberTags, RateLimit: route.ReadLimit, Auth: identityMemberReadAuth(),
		Handler: h.identityMemberGet(false, false),
	})
	route.Register(r, route.Route[identityMemberListRequest, identityMemberListResponse]{
		Method: http.MethodGet, Path: identityMemberPath, OperationID: "listProjectIdentityMemberships", Tags: identityMemberTags, RateLimit: route.ReadLimit, Auth: identityMemberReadAuth(),
		Handler: h.identityMemberList,
	})
	route.Register(r, route.Route[availableIdentityMemberRequest, availableIdentityMemberResponse]{
		Method: http.MethodGet, Path: "/{projectId}/memberships/available-identities", OperationID: "listAvailableProjectIdentities", Tags: identityMemberTags,
		RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), Handler: h.availableIdentityMembers,
	})
}

func (h *Handler) RegisterLegacyIdentityMembers(r *route.Router, v2 bool) {
	path := legacyIdentityMemberPath + "/{identityId}"
	h.registerIdentityMemberWrites(r, path, false)
	route.Register(r, route.Route[identityMemberRequest, identityMemberResponse]{
		Method: http.MethodGet, Path: path, Tags: legacyIdentityMemberTags, RateLimit: route.ReadLimit, Auth: identityMemberReadAuth(), Handler: h.identityMemberGet(true, v2),
	})
	route.Register(r, route.Route[legacyIdentityMemberListRequest, identityMemberListResponse]{
		Method: http.MethodGet, Path: legacyIdentityMemberPath, Tags: legacyIdentityMemberTags, RateLimit: route.ReadLimit, Auth: identityMemberReadAuth(), Handler: h.legacyIdentityMemberList(v2),
	})
	route.Register(r, route.Route[identityMemberByIDRequest, identityMemberResponse]{
		Method: http.MethodGet, Path: "/identity-memberships/{identityMembershipId}", Tags: legacyIdentityMemberTags, RateLimit: route.ReadLimit, Auth: identityMemberReadAuth(),
		Handler: h.identityMemberGetByMembershipID,
	})
}

func (h *Handler) registerIdentityMemberWrites(r *route.Router, path string, current bool) {
	var createID, deleteID string
	if current {
		createID, deleteID = "createProjectIdentityMembership", "deleteProjectIdentityMembership"
	}
	route.Register(r, route.Route[createIdentityMemberRequest, identityMembershipResponse]{
		Method: http.MethodPost, Path: path, OperationID: createID, Tags: legacyIdentityMemberTags, RateLimit: route.WriteLimit, Auth: identityMemberWriteAuth(), Handler: h.identityMemberCreate(current),
	})
	route.Register(r, route.Route[identityMemberRequest, identityMembershipResponse]{
		Method: http.MethodDelete, Path: path, OperationID: deleteID, Tags: legacyIdentityMemberTags, RateLimit: route.WriteLimit, Auth: identityMemberWriteAuth(), Handler: h.identityMemberDelete(current),
	})
	if current {
		route.Register(r, route.Route[updateIdentityMemberRequest, identityMembershipResponse]{
			Method: http.MethodPatch, Path: path, OperationID: "updateProjectIdentityMembership", Tags: legacyIdentityMemberTags, RateLimit: route.WriteLimit, Auth: identityMemberWriteAuth(),
			Handler: h.identityMemberUpdate,
		})
		return
	}
	route.Register(r, route.Route[updateIdentityMemberRequest, legacyIdentityMemberUpdateResponse]{
		Method: http.MethodPatch, Path: path, Tags: legacyIdentityMemberTags, RateLimit: route.WriteLimit, Auth: identityMemberWriteAuth(), Handler: h.legacyIdentityMemberUpdate,
	})
}

func roleInputs(wire []identityMemberRoleInput) ([]ac.RoleInput, []map[string]any, error) {
	if len(wire) > 50 {
		return nil, nil, roleIssue("too_big", "Array must contain at most 50 element(s)", "roles")
	}
	list := make([]ac.RoleInput, 0, len(wire))
	auditRoles := make([]map[string]any, 0, len(wire))
	for i, w := range wire {
		path := []any{"roles", i}
		if w.Role == nil {
			return nil, nil, roleIssue("invalid_type", "Required", append(path, "role")...)
		}
		if len(utf16.Encode([]rune(*w.Role))) > 255 {
			return nil, nil, roleIssue("too_big", "String must contain at most 255 character(s)", append(path, "role")...)
		}
		in := ac.RoleInput{Role: *w.Role, IsTemporary: w.IsTemporary}
		meta := map[string]any{"role": in.Role, "isTemporary": in.IsTemporary}
		if w.IsTemporary {
			if w.TemporaryMode == nil || *w.TemporaryMode != "relative" || w.TemporaryRange == nil || w.TemporaryAccessStartTime == nil {
				return nil, nil, roleIssue("invalid_union", "Invalid input", path...)
			}
			duration, ok := ac.ParseRange(*w.TemporaryRange)
			if !ok || duration <= 0 {
				return nil, nil, roleIssue("custom", "Temporary range must be a positive number", append(path, "temporaryRange")...)
			}
			start, err := time.Parse(time.RFC3339Nano, *w.TemporaryAccessStartTime)
			if err != nil || !strings.HasSuffix(*w.TemporaryAccessStartTime, "Z") {
				return nil, nil, roleIssue("invalid_string", "Invalid datetime", append(path, "temporaryAccessStartTime")...)
			}
			in.TemporaryRange, in.TemporaryAccessStartTime = *w.TemporaryRange, &start
			meta["temporaryMode"], meta["temporaryRange"], meta["temporaryAccessStartTime"] = *w.TemporaryMode, *w.TemporaryRange, *w.TemporaryAccessStartTime
		}
		list = append(list, in)
		auditRoles = append(auditRoles, meta)
	}
	return list, auditRoles, nil
}

func identityMemberRow(m *ac.Membership, projectID, identityID string) *identityMembershipResponse {
	return &identityMembershipResponse{Membership: identityMembershipRow{
		ID: m.ID(), ProjectID: projectID, IdentityID: identityID, CreatedAt: timestamp(m.CreatedAt()), UpdatedAt: timestamp(m.UpdatedAt()),
	}}
}

func (h *Handler) identityMemberCreate(current bool) func(context.Context, *createIdentityMemberRequest) (*identityMembershipResponse, error) {
	return func(ctx context.Context, req *createIdentityMemberRequest) (*identityMembershipResponse, error) {
		actor, err := auth.IdentityFromContext(ctx)
		if err != nil {
			return nil, err
		}
		roles, auditRoles, err := roleInputs(req.Body.Roles)
		if err != nil {
			return nil, err
		}
		if req.Body.Roles == nil {
			role := "no-access"
			if req.Body.Role != nil {
				role = strings.TrimSpace(*req.Body.Role)
			}
			if role == "" {
				return nil, errutil.BadRequest("You must provide either role or roles field")
			}
			roles = []ac.RoleInput{{Role: role}}
		}
		projectID, identityID := strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.IdentityID)
		row, err := h.svc.ChangeIdentityMember(ctx, actor, projectID, identityID, "create", roles)
		if err != nil {
			return nil, err
		}
		if current {
			meta := map[string]any{"identityId": identityID}
			if req.Body.Roles != nil {
				meta["roles"] = auditRoles
			}
			h.record(ctx, actor, projectID, audit.EventTypeCreateIdentityProjectMembership, meta)
		}
		return identityMemberRow(row, projectID, identityID), nil
	}
}

func (h *Handler) updateIdentityRoles(ctx context.Context, req *updateIdentityMemberRequest, current bool) (*ac.Membership, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if req.Body.Roles == nil {
		return nil, roleIssue("invalid_type", "Required", "roles")
	}
	if len(req.Body.Roles) == 0 {
		return nil, roleIssue("too_small", "Array must contain at least 1 element(s)", "roles")
	}
	roles, auditRoles, err := roleInputs(req.Body.Roles)
	if err != nil {
		return nil, err
	}
	p, id := strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.IdentityID)
	row, err := h.svc.ChangeIdentityMember(ctx, actor, p, id, "edit", roles)
	if err != nil {
		return nil, err
	}
	if current {
		h.record(ctx, actor, p, audit.EventTypeUpdateIdentityProjectMembership, audit.UpdateIdentityProjectMembershipEventMetadata{IdentityID: id, Roles: auditRoles})
	}
	return row, nil
}

func (h *Handler) identityMemberUpdate(ctx context.Context, req *updateIdentityMemberRequest) (*identityMembershipResponse, error) {
	row, err := h.updateIdentityRoles(ctx, req, true)
	if err != nil {
		return nil, err
	}
	return identityMemberRow(row, strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.IdentityID)), nil
}

func (h *Handler) legacyIdentityMemberUpdate(ctx context.Context, req *updateIdentityMemberRequest) (*legacyIdentityMemberUpdateResponse, error) {
	row, err := h.updateIdentityRoles(ctx, req, false)
	if err != nil {
		return nil, err
	}
	out := &legacyIdentityMemberUpdateResponse{Roles: make([]legacyIdentityMemberUpdatedRole, 0, len(row.Roles()))}
	for _, r := range row.Roles() {
		rec := r.Record()
		out.Roles = append(out.Roles, legacyIdentityMemberUpdatedRole{
			identityRoleFields: identityRoleWire(rec), ProjectMembershipID: row.ID(), CustomRoleID: rec.CustomRoleID,
			CreatedAt: timestamp(rec.CreatedAt), UpdatedAt: timestamp(rec.UpdatedAt),
		})
	}
	return out, nil
}

func (h *Handler) identityMemberDelete(current bool) func(context.Context, *identityMemberRequest) (*identityMembershipResponse, error) {
	return func(ctx context.Context, req *identityMemberRequest) (*identityMembershipResponse, error) {
		actor, err := auth.IdentityFromContext(ctx)
		if err != nil {
			return nil, err
		}
		p, id := strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.IdentityID)
		row, err := h.svc.ChangeIdentityMember(ctx, actor, p, id, "delete", nil)
		if err != nil {
			return nil, err
		}
		if current {
			h.record(ctx, actor, p, audit.EventTypeDeleteIdentityProjectMembership, audit.DeleteIdentityProjectMembershipEventMetadata{IdentityID: id})
		}
		return identityMemberRow(row, p, id), nil
	}
}

func identityOptionalString(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func identityTime(t *time.Time) *timestamp {
	if t == nil {
		return nil
	}
	z := timestamp(*t)
	return &z
}

func identityRoleWire(r ac.RoleAssignmentRecord) identityRoleFields {
	return identityRoleFields{
		ID: r.ID, Role: r.Role, IsTemporary: r.IsTemporary, TemporaryMode: identityOptionalString(r.TemporaryMode),
		TemporaryRange: identityOptionalString(r.TemporaryRange), TemporaryAccessStartTime: identityTime(r.TemporaryAccessStartTime),
		TemporaryAccessEndTime: identityTime(r.TemporaryAccessEndTime),
	}
}

type identityViewOptions struct{ legacy, lean, detail bool }

func memberWire(m service.IdentityMember, o identityViewOptions) identityMemberView {
	r := m.Membership.Record()
	out := identityMemberView{ID: r.ID, CreatedAt: timestamp(r.CreatedAt), UpdatedAt: timestamp(r.UpdatedAt),
		Roles: make([]identityMemberRoleView, 0, len(r.Roles)),
		Identity: identityMemberFactView{identityMemberName: identityMemberName{ID: m.Identity.ID.String(), Name: m.Identity.Name},
			AuthMethods: append([]string{}, m.Details.Methods...)},
	}
	if o.legacy || !o.detail {
		out.IdentityID = m.Identity.ID.String()
	}
	if !o.lean {
		out.Identity.ProjectID = &m.Identity.ProjectID
		out.Identity.OrgID = &m.Identity.OrgID
	}
	if o.detail && !o.lean {
		l := identityTime(r.LastLoginTime)
		out.LastLoginAuthMethod, out.LastLoginTime = &r.LastLoginAuthMethod, &l
	}
	if o.legacy {
		out.Project = &identityMemberName{ID: m.Project.ID(), Name: m.Project.Name()}
	} else {
		out.Identity.Disabled = &m.Identity.Disabled
		locked := append([]string{}, m.Details.LockedMethods...)
		out.Identity.LockedMethods = &locked
		if o.detail {
			out.Identity.DeleteProtected = &m.Identity.DeleteProtected
			metadata := make([]identityMemberMetadata, 0, len(m.Details.Metadata))
			for _, item := range m.Details.Metadata {
				metadata = append(metadata, identityMemberMetadata{ID: item.ID, Key: item.Key, Value: item.Value})
			}
			out.Identity.Metadata = &metadata
		}
	}
	for _, role := range r.Roles {
		wire := identityMemberRoleView{identityRoleFields: identityRoleWire(role), CustomRoleName: identityOptionalString(role.CustomRoleName), CustomRoleSlug: identityOptionalString(role.CustomRoleSlug)}
		if o.legacy {
			wire.CustomRoleID = &role.CustomRoleID
		}
		out.Roles = append(out.Roles, wire)
	}
	if o.legacy {
		slices.SortStableFunc(out.Roles, func(a, b identityMemberRoleView) int {
			name := func(r identityMemberRoleView) string {
				if r.CustomRoleName != nil {
					return *r.CustomRoleName
				}
				return r.Role
			}
			return strings.Compare(strings.ToLower(name(a)), strings.ToLower(name(b)))
		})
	}
	return out
}

func (h *Handler) identityMemberGet(legacy, lean bool) func(context.Context, *identityMemberRequest) (*identityMemberResponse, error) {
	return func(ctx context.Context, req *identityMemberRequest) (*identityMemberResponse, error) {
		actor, err := auth.IdentityFromContext(ctx)
		if err != nil {
			return nil, err
		}
		m, err := h.svc.GetIdentityMember(ctx, actor, strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.IdentityID), legacy)
		if err != nil {
			return nil, err
		}
		return &identityMemberResponse{Membership: memberWire(m, identityViewOptions{legacy: legacy, lean: lean, detail: true})}, nil
	}
}

func (h *Handler) identityMemberGetByMembershipID(ctx context.Context, req *identityMemberByIDRequest) (*identityMemberResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	m, err := h.svc.GetIdentityMemberByMembershipID(ctx, actor, strings.TrimSpace(req.ID))
	if err != nil {
		return nil, err
	}
	return &identityMemberResponse{Membership: memberWire(m, identityViewOptions{legacy: true, lean: true})}, nil
}

func (h *Handler) identityMemberPage(ctx context.Context, projectID string, page service.IdentityMemberPage, o identityViewOptions) (*identityMemberListResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	members, count, err := h.svc.ListIdentityMembers(ctx, actor, strings.TrimSpace(projectID), page)
	if err != nil {
		return nil, err
	}
	out := &identityMemberListResponse{Memberships: make([]identityMemberView, 0, len(members)), TotalCount: count}
	for _, m := range members {
		out.Memberships = append(out.Memberships, memberWire(m, o))
	}
	return out, nil
}

func (h *Handler) identityMemberList(ctx context.Context, req *identityMemberListRequest) (*identityMemberListResponse, error) {
	page := service.IdentityMemberPage{Limit: req.Limit, Offset: req.Offset, Search: strings.TrimSpace(req.Search)}
	if req.Roles != nil {
		page.Roles = strings.Split(*req.Roles, ",")
		for i := range page.Roles {
			page.Roles[i] = strings.TrimSpace(page.Roles[i])
		}
	}
	return h.identityMemberPage(ctx, req.ProjectID, page, identityViewOptions{})
}

func (h *Handler) legacyIdentityMemberList(lean bool) func(context.Context, *legacyIdentityMemberListRequest) (*identityMemberListResponse, error) {
	return func(ctx context.Context, req *legacyIdentityMemberListRequest) (*identityMemberListResponse, error) {
		page := service.IdentityMemberPage{Limit: req.Limit, Offset: req.Offset, Search: strings.TrimSpace(req.Search), Legacy: true, Descending: req.OrderDirection == "desc"}
		return h.identityMemberPage(ctx, req.ProjectID, page, identityViewOptions{legacy: true, lean: lean})
	}
}

func (h *Handler) availableIdentityMembers(ctx context.Context, req *availableIdentityMemberRequest) (*availableIdentityMemberResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	list, err := h.svc.AvailableIdentityMembers(ctx, actor, strings.TrimSpace(req.ProjectID))
	if err != nil {
		return nil, err
	}
	out := &availableIdentityMemberResponse{Identities: make([]identityMemberName, 0, len(list))}
	for _, m := range list {
		out.Identities = append(out.Identities, identityMemberName{ID: m.ID.String(), Name: m.Name})
	}
	return out, nil
}
