package handler

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/orgmembership/models"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Groups interface {
	UnlinkGroup(context.Context, *auth.Identity, uuid.UUID) (*models.GroupLink, string, error)
}

type Audit interface {
	Record(context.Context, *auth.Identity, *audit.RecordInput)
}

type Handler struct {
	groups      Groups
	memberships GroupMemberships
	audit       Audit
}

func New(groups Groups, memberships GroupMemberships, audits Audit) *Handler {
	return &Handler{groups: groups, memberships: memberships, audit: audits}
}

type unlinkReq struct {
	GroupID string `path:"groupId" validate:"uuid"`
}
type groupMembership struct {
	ID        uuid.UUID `json:"id"`
	GroupID   uuid.UUID `json:"groupId"`
	OrgID     uuid.UUID `json:"orgId"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}
type unlinkRes struct {
	GroupMembership groupMembership `json:"groupMembership"`
}

func (h *Handler) Register(r *route.Router) {
	h.registerGroupMembershipReads(r)
	route.Register(r, route.Route[unlinkReq, unlinkRes]{Method: http.MethodDelete, Path: "/memberships/groups/{groupId}",
		OperationID: "deleteOrganizationGroupMembership", Tags: []string{"Groups"}, RateLimit: route.WriteLimit,
		Description: "Unlink a group from the current organization. Only applicable in sub-organizations where the group is linked; cannot be used in the organization that owns the group.",
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken), Handler: h.unlink})
}

func (h *Handler) unlink(ctx context.Context, req *unlinkReq) (*unlinkRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(req.GroupID)
	if err != nil {
		return nil, err
	}
	row, name, err := h.groups.UnlinkGroup(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
		Type: audit.EventTypeUnlinkGroupFromSubOrg, Metadata: &audit.UnlinkGroupFromSubOrgEventMetadata{GroupID: id.String(), GroupName: name},
	}})
	return &unlinkRes{GroupMembership: groupMembership{ID: row.ID, GroupID: row.GroupID, OrgID: row.OrgID, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt}}, nil
}
