package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const defaultMemberRole = "operator"

type memberJSON struct {
	MembershipID    uuid.UUID          `json:"membershipId"`
	SignerID        uuid.UUID          `json:"signerId"`
	ActorUserID     *uuid.UUID         `json:"actorUserId"`
	ActorIdentityID *uuid.UUID         `json:"actorIdentityId"`
	ActorGroupID    *uuid.UUID         `json:"actorGroupId"`
	Role            string             `json:"role"`
	CustomRoleID    *uuid.UUID         `json:"customRoleId"`
	CreatedAt       time.Time          `json:"createdAt"`
	UpdatedAt       time.Time          `json:"updatedAt"`
	Details         map[string]*string `json:"details"`
}

// memberDetails shows the fields of the member's kind: name, email and username for a user, name and auth method
// for an identity, name and slug for a group.
func memberDetails(kind models.MemberKind, d *models.MemberDetails) map[string]*string {
	if d == nil {
		return nil
	}
	switch kind {
	case models.MemberUser:
		return map[string]*string{"name": d.Name, "email": d.Email, "username": d.Username}
	case models.MemberIdentity:
		return map[string]*string{"name": d.Name, "authMethod": d.AuthMethod}
	default:
		return map[string]*string{"name": d.Name, "slug": d.Slug}
	}
}

func toMember(m *models.Member) memberJSON {
	return memberJSON{
		MembershipID: m.MembershipID, SignerID: m.SignerID, ActorUserID: m.ActorUserID,
		ActorIdentityID: m.ActorIdentityID, ActorGroupID: m.ActorGroupID, Role: m.Role, CustomRoleID: m.CustomRoleID,
		CreatedAt: m.CreatedAt, UpdatedAt: m.UpdatedAt, Details: memberDetails(m.Kind(), m.Details),
	}
}

func toMembers(members []models.Member) []memberJSON {
	out := make([]memberJSON, len(members))
	for i := range members {
		out[i] = toMember(&members[i])
	}
	return out
}

type effectiveMemberJSON struct {
	ActorUserID     *uuid.UUID         `json:"actorUserId"`
	ActorIdentityID *uuid.UUID         `json:"actorIdentityId"`
	Role            string             `json:"role"`
	ViaGroupIDs     []uuid.UUID        `json:"viaGroupIds"`
	IsDirect        bool               `json:"isDirect"`
	Details         map[string]*string `json:"details"`
}

type membersRes struct {
	Memberships []memberJSON `json:"memberships"`
}

type effectiveMembersRes struct {
	Members []effectiveMemberJSON `json:"members"`
}

type membershipRes struct {
	Membership memberJSON `json:"membership"`
}

type removeMemberRes struct {
	MembershipID uuid.UUID `json:"membershipId"`
	SignerID     uuid.UUID `json:"signerId"`
}

type addUsersReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
	Body     struct {
		UserIDs []string `json:"userIds" validate:"max=100,dive,uuid"`
		Emails  []string `json:"emails" validate:"max=100,dive,email"`
		Role    *string  `json:"role" enum:"admin,operator,auditor" validate:"omitempty,oneof=admin operator auditor"`
	}
}

type addIdentityReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
	Body     struct {
		IdentityID string  `json:"identityId" validate:"required,uuid"`
		Role       *string `json:"role" enum:"admin,operator,auditor" validate:"omitempty,oneof=admin operator auditor"`
	}
}

type addGroupReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
	Body     struct {
		GroupID string  `json:"groupId" validate:"required,uuid"`
		Role    *string `json:"role" enum:"admin,operator,auditor" validate:"omitempty,oneof=admin operator auditor"`
	}
}

type roleBody struct {
	Role string `json:"role" validate:"required,oneof=admin operator auditor" enum:"admin,operator,auditor"`
}

type userMemberReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
	UserID   string `path:"userId" validate:"uuid"`
}

type identityMemberReq struct {
	SignerID   string `path:"signerId" validate:"uuid"`
	IdentityID string `path:"identityId" validate:"uuid"`
}

type groupMemberReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
	GroupID  string `path:"groupId" validate:"uuid"`
}

type updateUserRoleReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
	UserID   string `path:"userId" validate:"uuid"`
	Body     roleBody
}

type updateIdentityRoleReq struct {
	SignerID   string `path:"signerId" validate:"uuid"`
	IdentityID string `path:"identityId" validate:"uuid"`
	Body       roleBody
}

type updateGroupRoleReq struct {
	SignerID string `path:"signerId" validate:"uuid"`
	GroupID  string `path:"groupId" validate:"uuid"`
	Body     roleBody
}

func roleOrDefault(role *string) string {
	if role == nil {
		return defaultMemberRole
	}
	return *role
}

// memberScope reads the actor and the request's Certificate Manager project, which scopes every membership route.
func (h *Handler) memberScope(ctx context.Context, signerID string) (*auth.Identity, service.MemberScope, error) {
	actor, projectID, err := h.actor(ctx, nil)
	if err != nil {
		return nil, service.MemberScope{}, err
	}
	return actor, service.MemberScope{ProjectID: projectID, SignerID: uuid.MustParse(signerID)}, nil
}

// memberTelemetry sends a membership analytics event; a role is sent for adds and updates only.
func (h *Handler) memberTelemetry(ctx context.Context, actor *auth.Identity, event TelemetryEvent, scope service.MemberScope, kind models.MemberKind, role string) {
	properties := map[string]any{
		"orgId": actor.OrgID.String(), "projectId": scope.ProjectID, "signerId": scope.SignerID.String(), "memberType": string(kind),
	}
	if role != "" {
		properties["role"] = role
	}
	h.telemetry.Record(ctx, actor, event, properties)
}

func (h *Handler) registerMembers(r *route.Router) {
	h.registerMemberList(r, "/{signerId}/users", "listSignerUserMembers", models.MemberUser)
	h.registerMemberList(r, "/{signerId}/identities", "listSignerIdentityMembers", models.MemberIdentity)
	h.registerMemberList(r, "/{signerId}/groups", "listSignerGroupMembers", models.MemberGroup)
	h.registerEffectiveMembers(r, "/{signerId}/effective-users", "listSignerEffectiveUserMembers", models.MemberUser)
	h.registerEffectiveMembers(r, "/{signerId}/effective-identities", "listSignerEffectiveIdentityMembers", models.MemberIdentity)

	route.Register(r, route.Route[addUsersReq, addUsersRes]{
		Method: http.MethodPost, Path: "/{signerId}/users",
		OperationID: "addSignerUserMembers", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Validate: func(_ context.Context, req *addUsersReq) error {
			for i, email := range req.Body.Emails {
				if email != strings.ToLower(email) {
					return errutil.Invalid("Email must be lowercase", "emails", i)
				}
			}
			if len(req.Body.UserIDs)+len(req.Body.Emails) == 0 {
				return errutil.Invalid("Provide at least one userId or email.")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *addUsersReq) (*addUsersRes, error) {
			actor, scope, err := h.memberScope(ctx, req.SignerID)
			if err != nil {
				return nil, err
			}
			userIDs := make([]uuid.UUID, len(req.Body.UserIDs))
			for i, id := range req.Body.UserIDs {
				userIDs[i] = uuid.MustParse(id)
			}
			emails := req.Body.Emails
			if emails == nil {
				emails = []string{}
			}
			role := roleOrDefault(req.Body.Role)
			result, err := h.svc.AddUserMembers(ctx, actor, scope, userIDs, emails, role)
			if err != nil {
				return nil, err
			}
			added := len(result.Members)
			audited := []string{}
			for i := range result.Members {
				if id := result.Members[i].ActorUserID; id != nil {
					audited = append(audited, id.String())
				}
			}
			err = h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditAddMember, ProjectID: scope.ProjectID, SignerID: scope.SignerID,
				Member: MemberAudit{Kind: models.MemberUser, Role: role, Added: &added, UserIDs: audited},
			})
			if err != nil {
				return nil, err
			}
			h.memberTelemetry(ctx, actor, TelemetryMemberAdded, scope, models.MemberUser, role)
			return &addUsersRes{Memberships: toMembers(result.Members), Skipped: result.Skipped, Unresolved: result.Unresolved}, nil
		},
	})

	route.Register(r, route.Route[addIdentityReq, memberJSON]{
		Method: http.MethodPost, Path: "/{signerId}/identities",
		OperationID: "addSignerIdentityMember", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *addIdentityReq) (*memberJSON, error) {
			return h.addMember(ctx, req.SignerID, models.MemberRef{Kind: models.MemberIdentity, ID: uuid.MustParse(req.Body.IdentityID)}, roleOrDefault(req.Body.Role))
		},
	})

	route.Register(r, route.Route[addGroupReq, memberJSON]{
		Method: http.MethodPost, Path: "/{signerId}/groups",
		OperationID: "addSignerGroupMember", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *addGroupReq) (*memberJSON, error) {
			return h.addMember(ctx, req.SignerID, models.MemberRef{Kind: models.MemberGroup, ID: uuid.MustParse(req.Body.GroupID)}, roleOrDefault(req.Body.Role))
		},
	})

	route.Register(r, route.Route[updateUserRoleReq, membershipRes]{
		Method: http.MethodPatch, Path: "/{signerId}/users/{userId}",
		OperationID: "updateSignerUserRole", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *updateUserRoleReq) (*membershipRes, error) {
			return h.updateMemberRole(ctx, req.SignerID, models.MemberRef{Kind: models.MemberUser, ID: uuid.MustParse(req.UserID)}, req.Body.Role)
		},
	})
	route.Register(r, route.Route[updateIdentityRoleReq, membershipRes]{
		Method: http.MethodPatch, Path: "/{signerId}/identities/{identityId}",
		OperationID: "updateSignerIdentityRole", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *updateIdentityRoleReq) (*membershipRes, error) {
			return h.updateMemberRole(ctx, req.SignerID, models.MemberRef{Kind: models.MemberIdentity, ID: uuid.MustParse(req.IdentityID)}, req.Body.Role)
		},
	})
	route.Register(r, route.Route[updateGroupRoleReq, membershipRes]{
		Method: http.MethodPatch, Path: "/{signerId}/groups/{groupId}",
		OperationID: "updateSignerGroupRole", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *updateGroupRoleReq) (*membershipRes, error) {
			return h.updateMemberRole(ctx, req.SignerID, models.MemberRef{Kind: models.MemberGroup, ID: uuid.MustParse(req.GroupID)}, req.Body.Role)
		},
	})

	route.Register(r, route.Route[userMemberReq, removeMemberRes]{
		Method: http.MethodDelete, Path: "/{signerId}/users/{userId}",
		OperationID: "removeSignerUserMember", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *userMemberReq) (*removeMemberRes, error) {
			return h.removeMember(ctx, req.SignerID, models.MemberRef{Kind: models.MemberUser, ID: uuid.MustParse(req.UserID)})
		},
	})
	route.Register(r, route.Route[identityMemberReq, removeMemberRes]{
		Method: http.MethodDelete, Path: "/{signerId}/identities/{identityId}",
		OperationID: "removeSignerIdentityMember", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *identityMemberReq) (*removeMemberRes, error) {
			return h.removeMember(ctx, req.SignerID, models.MemberRef{Kind: models.MemberIdentity, ID: uuid.MustParse(req.IdentityID)})
		},
	})
	route.Register(r, route.Route[groupMemberReq, removeMemberRes]{
		Method: http.MethodDelete, Path: "/{signerId}/groups/{groupId}",
		OperationID: "removeSignerGroupMember", Tags: tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *groupMemberReq) (*removeMemberRes, error) {
			return h.removeMember(ctx, req.SignerID, models.MemberRef{Kind: models.MemberGroup, ID: uuid.MustParse(req.GroupID)})
		},
	})
}

type addUsersRes struct {
	Memberships []memberJSON `json:"memberships"`
	Skipped     []string     `json:"skipped"`
	Unresolved  []string     `json:"unresolved"`
}

func (h *Handler) registerMemberList(r *route.Router, path, operationID string, kind models.MemberKind) {
	route.Register(r, route.Route[signerPath, membersRes]{
		Method: http.MethodGet, Path: path,
		OperationID: operationID, Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *signerPath) (*membersRes, error) {
			actor, scope, err := h.memberScope(ctx, req.SignerID)
			if err != nil {
				return nil, err
			}
			members, err := h.svc.ListMembers(ctx, actor, scope, kind)
			if err != nil {
				return nil, err
			}
			return &membersRes{Memberships: toMembers(members)}, nil
		},
	})
}

func (h *Handler) registerEffectiveMembers(r *route.Router, path, operationID string, kind models.MemberKind) {
	route.Register(r, route.Route[signerPath, effectiveMembersRes]{
		Method: http.MethodGet, Path: path,
		OperationID: operationID, Tags: tags, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *signerPath) (*effectiveMembersRes, error) {
			actor, scope, err := h.memberScope(ctx, req.SignerID)
			if err != nil {
				return nil, err
			}
			members, err := h.svc.ListEffectiveMembers(ctx, actor, scope, kind)
			if err != nil {
				return nil, err
			}
			res := &effectiveMembersRes{Members: make([]effectiveMemberJSON, len(members))}
			for i, m := range members {
				id := m.ID
				e := effectiveMemberJSON{
					Role: m.Role, ViaGroupIDs: m.ViaGroupIDs, IsDirect: m.IsDirect, Details: memberDetails(kind, m.Details),
				}
				if kind == models.MemberUser {
					e.ActorUserID = &id
				} else {
					e.ActorIdentityID = &id
				}
				res.Members[i] = e
			}
			return res, nil
		},
	})
}

func (h *Handler) addMember(ctx context.Context, signerID string, member models.MemberRef, role string) (*memberJSON, error) {
	actor, scope, err := h.memberScope(ctx, signerID)
	if err != nil {
		return nil, err
	}
	added, err := h.svc.AddMember(ctx, actor, scope, member, role)
	if err != nil {
		return nil, err
	}
	err = h.audit.Record(ctx, actor, AuditEvent{
		Type: AuditAddMember, ProjectID: scope.ProjectID, SignerID: scope.SignerID,
		Member: MemberAudit{Kind: member.Kind, MemberID: member.ID, Role: role},
	})
	if err != nil {
		return nil, err
	}
	h.memberTelemetry(ctx, actor, TelemetryMemberAdded, scope, member.Kind, role)
	res := toMember(added)
	return &res, nil
}

func (h *Handler) updateMemberRole(ctx context.Context, signerID string, member models.MemberRef, role string) (*membershipRes, error) {
	actor, scope, err := h.memberScope(ctx, signerID)
	if err != nil {
		return nil, err
	}
	updated, err := h.svc.UpdateMemberRole(ctx, actor, scope, member, role)
	if err != nil {
		return nil, err
	}
	err = h.audit.Record(ctx, actor, AuditEvent{
		Type: AuditUpdateMember, ProjectID: scope.ProjectID, SignerID: scope.SignerID,
		Member: MemberAudit{Kind: member.Kind, MemberID: member.ID, Role: role},
	})
	if err != nil {
		return nil, err
	}
	h.memberTelemetry(ctx, actor, TelemetryMemberUpdated, scope, member.Kind, role)
	return &membershipRes{Membership: toMember(updated)}, nil
}

func (h *Handler) removeMember(ctx context.Context, signerID string, member models.MemberRef) (*removeMemberRes, error) {
	actor, scope, err := h.memberScope(ctx, signerID)
	if err != nil {
		return nil, err
	}
	removed, err := h.svc.RemoveMember(ctx, actor, scope, member)
	if err != nil {
		return nil, err
	}
	err = h.audit.Record(ctx, actor, AuditEvent{
		Type: AuditRemoveMember, ProjectID: scope.ProjectID, SignerID: scope.SignerID,
		Member: MemberAudit{Kind: member.Kind, MemberID: member.ID},
	})
	if err != nil {
		return nil, err
	}
	h.memberTelemetry(ctx, actor, TelemetryMemberRemoved, scope, member.Kind, "")
	return &removeMemberRes{MembershipID: removed.MembershipID, SignerID: scope.SignerID}, nil
}
