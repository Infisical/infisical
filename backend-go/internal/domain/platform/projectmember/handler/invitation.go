package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type inviteBody struct {
	Emails    []string  `json:"emails,omitempty" validate:"max=1000,dive,email,max=255"`
	Usernames []string  `json:"usernames,omitempty" validate:"max=1000,dive,max=255"`
	RoleSlugs *[]string `json:"roleSlugs,omitempty" validate:"omitempty,min=1,max=50,dive,max=255"`
}

type inviteReq struct {
	ProjectID string `path:"projectId"`
	Body      inviteBody
}

type legacyInviteMember struct {
	OrgMembershipID         string `json:"orgMembershipId"`
	WorkspaceEncryptedKey   string `json:"workspaceEncryptedKey"`
	WorkspaceEncryptedNonce string `json:"workspaceEncryptedNonce"`
}

type legacyInviteReq struct {
	WorkspaceID string `path:"workspaceId"`
	Body        struct {
		Members []legacyInviteMember `json:"members" validate:"required,min=1"`
	}
}

type orgMembershipRow struct {
	ID                  uuid.UUID  `json:"id"`
	OrgID               uuid.UUID  `json:"orgId"`
	Role                string     `json:"role"`
	Status              string     `json:"status"`
	IsActive            bool       `json:"isActive"`
	InviteEmail         *string    `json:"inviteEmail"`
	ProjectFavorites    []string   `json:"projectFavorites"`
	LastInvitedAt       *time.Time `json:"lastInvitedAt"`
	LastLoginAuthMethod *string    `json:"lastLoginAuthMethod"`
	LastLoginTime       *time.Time `json:"lastLoginTime"`
	CreatedAt           time.Time  `json:"createdAt"`
	UpdatedAt           time.Time  `json:"updatedAt"`
}

type legacyInviteRes struct {
	Success bool               `json:"success"`
	Data    []orgMembershipRow `json:"data"`
}

func (h *Handler) registerInvitations(r *route.Router, operationID string) {
	route.Register(r, route.Route[inviteReq, membershipRowsRes]{
		Method: http.MethodPost, Path: "/{projectId}/memberships", OperationID: operationID,
		Description: "Invite members to project", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *inviteReq) (*membershipRowsRes, error) {
			ids, err := (userIdentifiers{Emails: req.Body.Emails, Usernames: req.Body.Usernames}).values()
			if err != nil {
				return nil, err
			}
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			var roles []string
			if req.Body.RoleSlugs != nil {
				roles = *req.Body.RoleSlugs
			}
			members, err := h.svc.InviteMembers(ctx, actor, req.ProjectID, ids, roles, operationID != "")
			if err != nil {
				return nil, err
			}
			out := &membershipRowsRes{Memberships: make([]membershipRow, 0, len(members))}
			for _, member := range members {
				out.Memberships = append(out.Memberships, toMembershipRow(member))
			}
			return out, nil
		},
	})
}

func (h *Handler) registerLegacyInvitations(r *route.Router) {
	route.Register(r, route.Route[legacyInviteReq, legacyInviteRes]{
		Method: http.MethodPost, Path: "/{workspaceId}/memberships", RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *legacyInviteReq) (*legacyInviteRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			keys := make([]models.LegacyProjectKey, 0, len(req.Body.Members))
			for _, item := range req.Body.Members {
				id, err := uuid.Parse(strings.TrimSpace(item.OrgMembershipID))
				if err != nil {
					return nil, errutil.DatabaseErr("Failed to query organization memberships").WithErr(err)
				}
				keys = append(keys, models.LegacyProjectKey{
					OrgMembershipID: id, EncryptedKey: strings.TrimSpace(item.WorkspaceEncryptedKey), Nonce: strings.TrimSpace(item.WorkspaceEncryptedNonce),
				})
			}
			members, err := h.svc.AddLegacyMembers(ctx, actor, strings.TrimSpace(req.WorkspaceID), keys)
			if err != nil {
				return nil, err
			}
			out := &legacyInviteRes{Success: true, Data: make([]orgMembershipRow, 0, len(members))}
			for _, member := range members {
				record := member.Record()
				status := record.Status
				if status == "" {
					status = "accepted"
				}
				out.Data = append(out.Data, orgMembershipRow{
					ID: record.ID, OrgID: actor.OrgID, Role: "member", Status: status, IsActive: record.IsActive,
					InviteEmail: record.InviteEmail, ProjectFavorites: record.ProjectFavorites, LastInvitedAt: record.LastInvitedAt,
					LastLoginAuthMethod: record.LastLoginAuthMethod, LastLoginTime: record.LastLoginTime,
					CreatedAt: record.CreatedAt, UpdatedAt: record.UpdatedAt,
				})
			}
			return out, nil
		},
	})
}
