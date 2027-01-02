package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type membershipRow struct {
	ID        uuid.UUID `json:"id"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
	UserID    uuid.UUID `json:"userId"`
	ProjectID string    `json:"projectId"`
}

func toMembershipRow(member *access.Membership) membershipRow {
	return membershipRow{ID: member.ID(), CreatedAt: member.CreatedAt(), UpdatedAt: member.UpdatedAt(), UserID: member.Actor().ID, ProjectID: member.ProjectID()}
}

type membershipRowRes struct {
	Membership membershipRow `json:"membership"`
}

type membershipRowsRes struct {
	Memberships []membershipRow `json:"memberships"`
}

type userIdentifiers struct {
	Emails    []string `json:"emails,omitempty" validate:"max=1000,dive,email,max=255"`
	Usernames []string `json:"usernames,omitempty" validate:"max=1000,dive,max=255"`
}

func (b userIdentifiers) values() ([]string, error) {
	for _, email := range b.Emails {
		if email != strings.ToLower(email) {
			return nil, errutil.Invalid("Email must be lowercase", "emails")
		}
	}
	for _, username := range b.Usernames {
		if username != strings.ToLower(username) {
			return nil, errutil.Invalid("Username must be lowercase", "usernames")
		}
	}
	all := make([]string, 0, len(b.Emails)+len(b.Usernames))
	return append(append(all, b.Emails...), b.Usernames...), nil
}

type removeMemberReq struct {
	ProjectID    string `path:"projectId"`
	MembershipID string `path:"membershipId"`
}

type workspaceRemoveMemberReq struct {
	WorkspaceID  string `path:"workspaceId"`
	MembershipID string `path:"membershipId"`
}

type removeMembersReq struct {
	ProjectID string `path:"projectId"`
	Body      userIdentifiers
}

type leaveReq struct {
	ProjectID string `path:"projectId"`
}

func (h *Handler) removeMember(ctx context.Context, projectID, membershipID string, canonical bool) (*membershipRowRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	member, err := h.svc.RemoveMembership(ctx, actor, strings.TrimSpace(projectID), strings.TrimSpace(membershipID), canonical)
	if err != nil {
		return nil, err
	}
	return &membershipRowRes{Membership: toMembershipRow(member)}, nil
}

func (h *Handler) registerBulkRemoval(r *route.Router, operationID string) {
	route.Register(r, route.Route[removeMembersReq, membershipRowsRes]{
		Method: http.MethodDelete, Path: "/{projectId}/memberships", OperationID: operationID,
		Description: "Remove members from project", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *removeMembersReq) (*membershipRowsRes, error) {
			identifiers, err := req.Body.values()
			if err != nil {
				return nil, err
			}
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			members, err := h.svc.RemoveMemberships(ctx, actor, req.ProjectID, identifiers, operationID != "")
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

func (h *Handler) registerRemoval(r *route.Router) {
	h.registerBulkRemoval(r, "removeProjectMembers")
	route.Register(r, route.Route[removeMemberReq, membershipRowRes]{
		Method: http.MethodDelete, Path: "/{projectId}/memberships/{membershipId}", OperationID: "deleteProjectMembership",
		Description: "Delete project user membership", RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *removeMemberReq) (*membershipRowRes, error) {
			return h.removeMember(ctx, req.ProjectID, req.MembershipID, true)
		},
	})
	route.Register(r, route.Route[leaveReq, membershipRowRes]{
		Method: http.MethodDelete, Path: "/{projectId}/leave", OperationID: "leaveProject", RateLimit: route.WriteLimit, Auth: sessionAuth,
		Handler: func(ctx context.Context, req *leaveReq) (*membershipRowRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			member, err := h.svc.LeaveProject(ctx, actor, strings.TrimSpace(req.ProjectID))
			if err != nil {
				return nil, err
			}
			return &membershipRowRes{Membership: toMembershipRow(member)}, nil
		},
	})
}

func (h *Handler) registerWorkspaceRemoval(r *route.Router) {
	route.Register(r, route.Route[workspaceRemoveMemberReq, membershipRowRes]{
		Method: http.MethodDelete, Path: "/{workspaceId}/memberships/{membershipId}",
		Description: "Delete project user membership", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *workspaceRemoveMemberReq) (*membershipRowRes, error) {
			return h.removeMember(ctx, req.WorkspaceID, req.MembershipID, false)
		},
	})
}
