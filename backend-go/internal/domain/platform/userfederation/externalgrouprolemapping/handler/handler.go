// Package handler exposes group to org role mappings over HTTP.
// Spec: backend/src/domains/platform/user-federation/ce/router/external-group-role-mapping-router.ts.
package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AuditLog records what a request did.
type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
}

func New(svc *service.Service, auditLog AuditLog) *Handler {
	return &Handler{svc: svc, audit: auditLog}
}

// mapping is the wire shape (ExternalGroupOrgRoleMappingsSchema).
type mapping struct {
	ID        uuid.UUID  `json:"id"`
	GroupName string     `json:"groupName"`
	Role      string     `json:"role"`
	RoleID    *uuid.UUID `json:"roleId"`
	OrgID     uuid.UUID  `json:"orgId"`
	CreatedAt time.Time  `json:"createdAt"`
	UpdatedAt time.Time  `json:"updatedAt"`
}

type requestedMapping struct {
	GroupName string `json:"groupName" doc:"The name of the group in the SCIM provider."`
	RoleSlug  string `json:"roleSlug" doc:"The slug of the role that group members should be assigned when provisioned."`
}

type (
	listReq    struct{}
	replaceReq struct {
		Body struct {
			Mappings []requestedMapping `json:"mappings" validate:"required,max=500"`
		}
	}
)

func toRes(rows []models.Row) *[]mapping {
	out := make([]mapping, len(rows))
	for i, r := range rows {
		out[i] = mapping{ID: r.ID, GroupName: r.GroupName, Role: r.Role, RoleID: r.RoleID, OrgID: r.OrgID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
	}
	return &out
}

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// normalize trims and validates a requested mapping as the Zod body schema does.
func normalize(index int, m requestedMapping) (requestedMapping, error) {
	m.GroupName, m.RoleSlug = strings.TrimSpace(m.GroupName), strings.TrimSpace(m.RoleSlug)
	switch n := utf8.RuneCountInString(m.GroupName); {
	case n < 1:
		return m, errutil.Invalid("String must contain at least 1 character(s)", "mappings", index, "groupName")
	case n > 255:
		return m, errutil.Invalid("String must contain at most 255 character(s)", "mappings", index, "groupName")
	}
	switch n := utf8.RuneCountInString(m.RoleSlug); {
	case n < 1:
		return m, errutil.Invalid("Slug field must be at least 1 lowercase character", "mappings", index, "roleSlug")
	case n > 64:
		return m, errutil.Invalid("Slug field must be at most 64 lowercase characters", "mappings", index, "roleSlug")
	case !slugPattern.MatchString(m.RoleSlug):
		return m, errutil.Invalid("Slug field can only contain lowercase letters, numbers, and hyphens", "mappings", index, "roleSlug")
	}
	return m, nil
}

// Register mounts the routes; the caller supplies the /api/v1/scim/group-org-role-mappings prefix.
func (h *Handler) Register(r *route.Router) {
	tags := []string{"SCIM"}

	route.Register(r, route.Route[listReq, []mapping]{
		Method: http.MethodGet, Path: "/",
		OperationID: "listExternalGroupOrgRoleMappings", Tags: tags, RateLimit: route.ReadLimit,
		Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, _ *listReq) (*[]mapping, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			rows, err := h.svc.List(ctx, actor)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				Event: auditlog.Event{Type: auditlog.EventTypeGetExternalGroupOrgRoleMappings},
			})
			return toRes(rows), nil
		},
	})

	// PUT, since one request creates, updates and deletes mappings.
	route.Register(r, route.Route[replaceReq, []mapping]{
		Method: http.MethodPut, Path: "/",
		OperationID: "updateExternalGroupOrgRoleMappings", Tags: tags, RateLimit: route.WriteLimit,
		Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(ctx context.Context, req *replaceReq) (*[]mapping, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			sent := make([]requestedMapping, len(req.Body.Mappings))
			requested := make([]service.Request, len(sent))
			for i, m := range req.Body.Mappings {
				if sent[i], err = normalize(i, m); err != nil {
					return nil, err
				}
				requested[i] = service.Request{GroupName: sent[i].GroupName, RoleSlug: sent[i].RoleSlug}
			}
			rows, err := h.svc.Replace(ctx, actor, requested)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				Event: auditlog.Event{
					Type:     auditlog.EventTypeUpdateExternalGroupOrgRoleMappings,
					Metadata: map[string]any{"mappings": sent},
				},
			})
			return toRes(rows), nil
		},
	})
}
