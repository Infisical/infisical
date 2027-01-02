package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type userAuditReq struct {
	ProjectID    string `path:"projectId" validate:"required"`
	MembershipID string `path:"membershipId" validate:"required"`
	Include      string `query:"includeFolderPermissions" default:"true"`
}
type identityAuditReq struct {
	ProjectID  string `path:"projectId" validate:"required"`
	IdentityID string `path:"identityId" validate:"required"`
	Include    string `query:"includeFolderPermissions" default:"true"`
}
type auditSource struct {
	ID          string            `json:"id"`
	Type        string            `json:"type" enum:"role,group_role,additional_privilege"`
	Name        string            `json:"name"`
	Slug        string            `json:"slug,omitempty"`
	GroupID     string            `json:"groupId,omitempty"`
	GroupName   string            `json:"groupName,omitempty"`
	Temporary   bool              `json:"isTemporary"`
	Start       string            `json:"temporaryAccessStartTime,omitempty"`
	End         string            `json:"temporaryAccessEndTime,omitempty"`
	Permissions []json.RawMessage `json:"permissions"`
}
type auditRes struct {
	Sources []auditSource `json:"sources"`
}

func includeFolderPermissions(raw string) bool {
	value := strings.TrimSpace(raw)
	if value == "" || strings.EqualFold(value, "false") {
		return false
	}
	if n, err := strconv.ParseFloat(value, 64); err == nil && n == 0 {
		return false
	}
	return true
}
func (h *Handler) audit(ctx context.Context, project, target string, kind access.ActorKind, include string) (*auditRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	sources, err := h.svc.Audit(ctx, actor, strings.TrimSpace(project), strings.TrimSpace(target), kind, includeFolderPermissions(include))
	if err != nil {
		return nil, err
	}
	out := make([]auditSource, len(sources))
	for i, s := range sources {
		item := auditSource{ID: s.ID, Type: s.Type, Name: s.Name, Slug: s.Slug, GroupID: s.GroupID, GroupName: s.GroupName, Temporary: s.Temporary, Permissions: []json.RawMessage{}}
		if s.Start != nil {
			item.Start = iso(*s.Start)
		}
		if s.End != nil {
			item.End = iso(*s.End)
		}
		if err := json.Unmarshal(s.Permissions, &item.Permissions); err != nil {
			return nil, err
		}
		out[i] = item
	}
	return &auditRes{Sources: out}, nil
}
func (h *Handler) registerAudit(r *route.Router) {
	authenticated := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	route.Register(r, route.Route[userAuditReq, auditRes]{
		Method: http.MethodGet, Path: "/{projectId}/memberships/{membershipId}/permissions/audit", OperationID: "getProjectMembershipPermissionAudit",
		Auth: authenticated, RateLimit: route.ReadLimit, Hidden: true,
		Handler: func(ctx context.Context, r *userAuditReq) (*auditRes, error) {
			return h.audit(ctx, r.ProjectID, r.MembershipID, access.ActorUser, r.Include)
		},
	})
	route.Register(r, route.Route[identityAuditReq, auditRes]{
		Method: http.MethodGet, Path: "/{projectId}/memberships/identities/{identityId}/permissions/audit",
		Auth: authenticated, RateLimit: route.ReadLimit, Hidden: true,
		Handler: func(ctx context.Context, r *identityAuditReq) (*auditRes, error) {
			return h.audit(ctx, r.ProjectID, r.IdentityID, access.ActorIdentity, r.Include)
		},
	})
}
