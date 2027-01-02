package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/domain/certificates/pkiapplication/service"
	telemetry "github.com/infisical/api/internal/domain/platform/telemetry/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Spec: backend/src/server/routes/v1/pki-application-membership-routers.

// ApplicationMember is the wire shape of a member (ApplicationMemberSchema).
type ApplicationMember struct {
	MembershipID    uuid.UUID      `json:"membershipId"`
	ApplicationID   uuid.UUID      `json:"applicationId"`
	ActorUserID     *uuid.UUID     `json:"actorUserId"`
	ActorIdentityID *uuid.UUID     `json:"actorIdentityId"`
	ActorGroupID    *uuid.UUID     `json:"actorGroupId"`
	Role            string         `json:"role"`
	CustomRoleID    *uuid.UUID     `json:"customRoleId"`
	CreatedAt       time.Time      `json:"createdAt"`
	UpdatedAt       time.Time      `json:"updatedAt"`
	Details         map[string]any `json:"details"`
}

func memberDetails(d *models.MemberDetails) map[string]any {
	if d == nil {
		return nil
	}
	switch d.Kind {
	case models.MemberUser:
		return map[string]any{"name": d.Name, "email": d.Email, "username": d.Username}
	case models.MemberIdentity:
		return map[string]any{"name": d.Name, "authMethod": d.AuthMethod}
	case models.MemberGroup:
		return map[string]any{"name": d.Name, "slug": d.Slug}
	}
	return nil
}

func toMember(v service.MemberView) ApplicationMember {
	return ApplicationMember{
		MembershipID: v.MembershipID, ApplicationID: v.ApplicationID,
		ActorUserID: v.ActorOf(models.MemberUser), ActorIdentityID: v.ActorOf(models.MemberIdentity), ActorGroupID: v.ActorOf(models.MemberGroup),
		Role: v.Role, CustomRoleID: v.CustomRoleID, CreatedAt: v.CreatedAt, UpdatedAt: v.UpdatedAt,
		Details: memberDetails(v.Details),
	}
}

type (
	membersRes struct {
		Memberships []ApplicationMember `json:"memberships"`
	}
	memberRes struct {
		Membership ApplicationMember `json:"membership"`
	}
	removeMemberRes struct {
		MembershipID  uuid.UUID `json:"membershipId"`
		ApplicationID uuid.UUID `json:"applicationId"`
	}
	roleBody struct {
		Role string `json:"role" validate:"required"`
	}
	userMemberReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		UserID        uuid.UUID `path:"userId"`
	}
	userRoleReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		UserID        uuid.UUID `path:"userId"`
		Body          roleBody
	}
	identityMemberReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		IdentityID    uuid.UUID `path:"identityId"`
	}
	identityRoleReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		IdentityID    uuid.UUID `path:"identityId"`
		Body          roleBody
	}
	groupMemberReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		GroupID       uuid.UUID `path:"groupId"`
	}
	groupRoleReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		GroupID       uuid.UUID `path:"groupId"`
		Body          roleBody
	}
	addUsersReq struct {
		ApplicationID uuid.UUID `path:"applicationId"`
		Body          struct {
			UserIDs []string `json:"userIds" validate:"omitempty,max=100,dive,uuid"`
			Emails  []string `json:"emails" validate:"omitempty,max=100,dive,email"`
			Role    *string  `json:"role" validate:"omitempty,min=1"`
		}
	}
	addUsersRes struct {
		Memberships []ApplicationMember `json:"memberships"`
		Skipped     []string            `json:"skipped"`
		Unresolved  []string            `json:"unresolved"`
	}
)

func (h *Handler) memberTelemetry(ctx context.Context, actor *auth.Identity, event telemetry.Event, projectID string, applicationID uuid.UUID, kind models.MemberKind, role *string) {
	properties := map[string]any{
		"applicationId": applicationID.String(), "orgId": actor.OrgID.String(), "projectId": projectID, "memberType": string(kind),
	}
	if role != nil {
		properties["role"] = *role
	}
	h.recorder.Telemetry(ctx, actor, event, properties)
}

// memberAudit fills the actor id and name fields of the member's kind.
type memberAudit struct {
	userID, userName, identityID, identityName, groupID, groupName *string
}

func auditMember(v service.MemberView) memberAudit {
	id := v.ActorID.String()
	var name *string
	if v.Details != nil {
		name = v.Details.Name
	}
	switch v.Kind {
	case models.MemberUser:
		return memberAudit{userID: &id, userName: v.Details.Label()}
	case models.MemberIdentity:
		return memberAudit{identityID: &id, identityName: name}
	case models.MemberGroup:
		return memberAudit{groupID: &id, groupName: name}
	}
	return memberAudit{}
}

func (h *Handler) auditAdded(ctx context.Context, actor *auth.Identity, projectID string, v service.MemberView) {
	a := auditMember(v)
	h.recorder.Audit(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeAddPkiApplicationMember, Metadata: auditlog.AddPkiApplicationMemberEventMetadata{
		ApplicationID: v.ApplicationID.String(), ApplicationName: &v.ApplicationName, MembershipID: v.MembershipID.String(),
		UserID: a.userID, UserName: a.userName, IdentityID: a.identityID, IdentityName: a.identityName, GroupID: a.groupID, GroupName: a.groupName,
		Role: v.Role,
	}})
}

func (h *Handler) registerMembers(r *route.Router, mw []func(http.Handler) http.Handler) {
	h.registerListMembers(r, mw, models.MemberUser, "/{applicationId}/users", "listPkiApplicationUserMembers", "List user members of an application.")
	h.registerListMembers(r, mw, models.MemberIdentity, "/{applicationId}/identities", "listPkiApplicationIdentityMembers", "List identity members of an application.")
	h.registerListMembers(r, mw, models.MemberGroup, "/{applicationId}/groups", "listPkiApplicationGroupMembers", "List group members of an application.")
	h.registerAddUsers(r, mw)

	const user, identity, group = "/{applicationId}/users/{userId}", "/{applicationId}/identities/{identityId}", "/{applicationId}/groups/{groupId}"
	route.Register(r, route.Route[userRoleReq, memberRes]{
		Method: http.MethodPatch, Path: user, OperationID: "updatePkiApplicationUserMemberRole",
		Description: "Update the role of a user member on an application.",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: authNoOAuth(), Middleware: mw,
		Handler: func(ctx context.Context, req *userRoleReq) (*memberRes, error) {
			return h.updateMember(ctx, models.MemberUser, req.ApplicationID, req.UserID, req.Body.Role)
		},
	})
	route.Register(r, route.Route[userMemberReq, removeMemberRes]{
		Method: http.MethodDelete, Path: user, OperationID: "removePkiApplicationUserMember",
		Description: "Remove a user from an application.",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: authNoOAuth(), Middleware: mw,
		Handler: func(ctx context.Context, req *userMemberReq) (*removeMemberRes, error) {
			return h.removeMember(ctx, models.MemberUser, req.ApplicationID, req.UserID)
		},
	})

	route.Register(r, route.Route[identityRoleReq, memberRes]{
		Method: http.MethodPost, Path: identity, OperationID: "addPkiApplicationIdentityMember",
		Description: "Add an identity as a member of an application.",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: authNoOAuth(), Middleware: mw,
		Handler: func(ctx context.Context, req *identityRoleReq) (*memberRes, error) {
			return h.addMember(ctx, models.MemberIdentity, req.ApplicationID, req.IdentityID, req.Body.Role)
		},
	})
	route.Register(r, route.Route[identityRoleReq, memberRes]{
		Method: http.MethodPatch, Path: identity, OperationID: "updatePkiApplicationIdentityMemberRole",
		Description: "Update the role of an identity member on an application.",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: authNoOAuth(), Middleware: mw,
		Handler: func(ctx context.Context, req *identityRoleReq) (*memberRes, error) {
			return h.updateMember(ctx, models.MemberIdentity, req.ApplicationID, req.IdentityID, req.Body.Role)
		},
	})
	route.Register(r, route.Route[identityMemberReq, removeMemberRes]{
		Method: http.MethodDelete, Path: identity, OperationID: "removePkiApplicationIdentityMember",
		Description: "Remove an identity from an application.",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: authNoOAuth(), Middleware: mw,
		Handler: func(ctx context.Context, req *identityMemberReq) (*removeMemberRes, error) {
			return h.removeMember(ctx, models.MemberIdentity, req.ApplicationID, req.IdentityID)
		},
	})

	route.Register(r, route.Route[groupRoleReq, memberRes]{
		Method: http.MethodPost, Path: group, OperationID: "addPkiApplicationGroupMember",
		Description: "Add a group as a member of an application.",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: authNoOAuth(), Middleware: mw,
		Handler: func(ctx context.Context, req *groupRoleReq) (*memberRes, error) {
			return h.addMember(ctx, models.MemberGroup, req.ApplicationID, req.GroupID, req.Body.Role)
		},
	})
	route.Register(r, route.Route[groupRoleReq, memberRes]{
		Method: http.MethodPatch, Path: group, OperationID: "updatePkiApplicationGroupMemberRole",
		Description: "Update the role of a group member on an application.",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: authNoOAuth(), Middleware: mw,
		Handler: func(ctx context.Context, req *groupRoleReq) (*memberRes, error) {
			return h.updateMember(ctx, models.MemberGroup, req.ApplicationID, req.GroupID, req.Body.Role)
		},
	})
	route.Register(r, route.Route[groupMemberReq, removeMemberRes]{
		Method: http.MethodDelete, Path: group, OperationID: "removePkiApplicationGroupMember",
		Description: "Remove a group from an application.",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: authNoOAuth(), Middleware: mw,
		Handler: func(ctx context.Context, req *groupMemberReq) (*removeMemberRes, error) {
			return h.removeMember(ctx, models.MemberGroup, req.ApplicationID, req.GroupID)
		},
	})
}

func (h *Handler) registerListMembers(r *route.Router, mw []func(http.Handler) http.Handler, kind models.MemberKind, path, operationID, description string) {
	route.Register(r, route.Route[applicationIDReq, membersRes]{
		Method: http.MethodGet, Path: path, OperationID: operationID, Description: description,
		Tags: tags, RateLimit: route.ReadLimit, Auth: authAll(), Middleware: mw,
		Handler: func(ctx context.Context, req *applicationIDReq) (*membersRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			views, err := h.svc.ListMembers(ctx, actor, projectID, req.ApplicationID, kind)
			if err != nil {
				return nil, err
			}
			h.recorder.Audit(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeListPkiApplicationMembers, Metadata: auditlog.ListPkiApplicationMembersEventMetadata{
				ApplicationID: req.ApplicationID.String(),
			}})
			res := &membersRes{Memberships: make([]ApplicationMember, len(views))}
			for i, v := range views {
				res.Memberships[i] = toMember(v)
			}
			return res, nil
		},
	})
}

func (h *Handler) addMember(ctx context.Context, kind models.MemberKind, applicationID, actorID uuid.UUID, role string) (*memberRes, error) {
	actor, projectID, err := h.project(ctx)
	if err != nil {
		return nil, err
	}
	view, err := h.svc.AddMember(ctx, actor, service.MemberRef{ProjectID: projectID, ApplicationID: applicationID, Kind: kind, ActorID: actorID}, role)
	if err != nil {
		return nil, err
	}
	h.auditAdded(ctx, actor, projectID, *view)
	h.memberTelemetry(ctx, actor, telemetry.EventPkiApplicationMemberAdded, projectID, applicationID, kind, &role)
	return &memberRes{Membership: toMember(*view)}, nil
}

func (h *Handler) updateMember(ctx context.Context, kind models.MemberKind, applicationID, actorID uuid.UUID, role string) (*memberRes, error) {
	actor, projectID, err := h.project(ctx)
	if err != nil {
		return nil, err
	}
	view, err := h.svc.UpdateMemberRole(ctx, actor, service.MemberRef{ProjectID: projectID, ApplicationID: applicationID, Kind: kind, ActorID: actorID}, role)
	if err != nil {
		return nil, err
	}
	a := auditMember(*view)
	h.recorder.Audit(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeUpdatePkiApplicationMemberRole, Metadata: auditlog.UpdatePkiApplicationMemberRoleEventMetadata{
		ApplicationID: view.ApplicationID.String(), ApplicationName: &view.ApplicationName, MembershipID: view.MembershipID.String(),
		UserID: a.userID, UserName: a.userName, IdentityID: a.identityID, IdentityName: a.identityName, GroupID: a.groupID, GroupName: a.groupName,
		Role: view.Role,
	}})
	h.memberTelemetry(ctx, actor, telemetry.EventPkiApplicationMemberUpdated, projectID, applicationID, kind, &role)
	return &memberRes{Membership: toMember(*view)}, nil
}

func (h *Handler) removeMember(ctx context.Context, kind models.MemberKind, applicationID, actorID uuid.UUID) (*removeMemberRes, error) {
	actor, projectID, err := h.project(ctx)
	if err != nil {
		return nil, err
	}
	view, err := h.svc.RemoveMember(ctx, actor, service.MemberRef{ProjectID: projectID, ApplicationID: applicationID, Kind: kind, ActorID: actorID})
	if err != nil {
		return nil, err
	}
	a := auditMember(*view)
	h.recorder.Audit(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeRemovePkiApplicationMember, Metadata: auditlog.RemovePkiApplicationMemberEventMetadata{
		ApplicationID: view.ApplicationID.String(), ApplicationName: &view.ApplicationName, MembershipID: view.MembershipID.String(),
		UserID: a.userID, UserName: a.userName, IdentityID: a.identityID, IdentityName: a.identityName, GroupID: a.groupID, GroupName: a.groupName,
	}})
	h.memberTelemetry(ctx, actor, telemetry.EventPkiApplicationMemberRemoved, projectID, applicationID, kind, nil)
	return &removeMemberRes{MembershipID: view.MembershipID, ApplicationID: view.ApplicationID}, nil
}

func (h *Handler) registerAddUsers(r *route.Router, mw []func(http.Handler) http.Handler) {
	route.Register(r, route.Route[addUsersReq, addUsersRes]{
		Method: http.MethodPost, Path: "/{applicationId}/users", OperationID: "addPkiApplicationUserMembers",
		Description: "Add user members to an application by userId, email, or username. Only users who are already members of the project can be added.",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: authNoOAuth(), Middleware: mw,
		Validate: func(_ context.Context, req *addUsersReq) error {
			for _, email := range req.Body.Emails {
				if email != strings.ToLower(email) {
					return errutil.Invalid("Email must be lowercase", "emails")
				}
			}
			if len(req.Body.UserIDs)+len(req.Body.Emails) == 0 {
				return errutil.Invalid("Provide at least one userId or email.")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *addUsersReq) (*addUsersRes, error) {
			actor, projectID, err := h.project(ctx)
			if err != nil {
				return nil, err
			}
			role := models.RoleOperator
			if req.Body.Role != nil {
				role = *req.Body.Role
			}
			emails := req.Body.Emails
			if emails == nil {
				emails = []string{}
			}
			result, err := h.svc.AddUserMembers(ctx, actor, service.AddUsersInput{
				ProjectID: projectID, ApplicationID: req.ApplicationID, UserIDs: parseUUIDs(req.Body.UserIDs), Emails: emails, Role: role,
			})
			if err != nil {
				return nil, err
			}
			res := &addUsersRes{Memberships: make([]ApplicationMember, len(result.Memberships)), Skipped: result.Skipped, Unresolved: result.Unresolved}
			for i, v := range result.Memberships {
				h.auditAdded(ctx, actor, projectID, v)
				h.memberTelemetry(ctx, actor, telemetry.EventPkiApplicationMemberAdded, projectID, req.ApplicationID, models.MemberUser, &role)
				res.Memberships[i] = toMember(v)
			}
			return res, nil
		},
	})
}
