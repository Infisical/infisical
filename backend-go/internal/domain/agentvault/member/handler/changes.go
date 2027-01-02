package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"

	avhandler "github.com/infisical/api/internal/domain/agentvault/agentvault/handler"
	"github.com/infisical/api/internal/domain/agentvault/member/models"
	"github.com/infisical/api/internal/domain/agentvault/member/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AuditLog records the events a membership change writes.
type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

var roles = []string{models.RoleAdmin, models.RoleMember}

// emailPattern is Zod's email check.
var emailPattern = regexp.MustCompile(`(?i)^[A-Z0-9_'+\-.]*[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$`)

func isEmail(address string) bool {
	return !strings.HasPrefix(address, ".") && !strings.Contains(address, "..") && emailPattern.MatchString(address)
}

type (
	addReq struct {
		Body struct {
			avhandler.ActorIDs
			Emails    *[]string `json:"emails"`
			Usernames *[]string `json:"usernames"`
			Role      *string   `json:"role" enum:"admin,member"`
			ProjectID *string   `json:"projectId"`
		}
		ids service.IDs
	}
	roleReq struct {
		Body struct {
			avhandler.ActorIDs
			Role      *string `json:"role" enum:"admin,member"`
			ProjectID *string `json:"projectId"`
		}
		ids service.IDs
	}
	revokeReq struct {
		Body struct {
			avhandler.ActorIDs
			ProjectID *string `json:"projectId"`
		}
		ids service.IDs
	}

	refRes     struct{ models.Ref }
	skippedRes struct{ models.NamedRef }
	writtenRes struct{ models.Written }

	addRes struct {
		Members []writtenRes `json:"members"`
		Skipped []skippedRes `json:"skipped"`
	}
	roleRes struct {
		Members []writtenRes `json:"members"`
		Skipped []refRes     `json:"skipped"`
	}
	revokeRes struct {
		Members []refRes `json:"members"`
		Skipped []refRes `json:"skipped"`
	}
)

func (r refRes) MarshalJSON() ([]byte, error) {
	return marshal(map[string]any{"type": r.Type, "id": r.ID})
}

func (s skippedRes) MarshalJSON() ([]byte, error) {
	return marshal(map[string]any{"type": s.Type, "id": s.ID, "identifier": s.Identifier})
}

func (w writtenRes) MarshalJSON() ([]byte, error) {
	return marshal(map[string]any{"type": w.Type, "id": w.ID, "role": w.Role, "addedAt": w.AddedAt.UTC().Format(time.RFC3339Nano)})
}

func serviceIDs(a avhandler.ActorIDs) service.IDs {
	return service.IDs{UserIDs: a.Users(), GroupIDs: a.Groups(), MachineIdentityIDs: a.Identities()}
}

// checkRole reports a missing or unknown role; either stops the refines from running, as a Zod abort does.
func checkRole(role *string) (issues []errutil.Issue, aborted bool) {
	switch {
	case role == nil:
		return []errutil.Issue{errutil.Required("string", "role")}, true
	case *role != models.RoleAdmin && *role != models.RoleMember:
		return []errutil.Issue{errutil.InvalidEnum(roles, *role, "role")}, true
	}
	return nil, false
}

func lowercaseIssue(values []string, message, path string) []errutil.Issue {
	for _, v := range values {
		if v != strings.ToLower(v) {
			return []errutil.Issue{errutil.Custom(message, path)}
		}
	}
	return nil
}

func validateAdd(_ context.Context, req *addReq) error {
	b := &req.Body
	issues := b.Check()
	emails := []string{}
	if b.Emails != nil {
		emails = *b.Emails
	}
	for i, email := range emails {
		if !isEmail(email) {
			issues = append(issues, errutil.InvalidString("email", "emails", i))
		}
	}
	issues = append(issues, lowercaseIssue(emails, "Email must be lowercase", "emails")...)
	usernames := []string{}
	if b.Usernames != nil {
		for i, u := range *b.Usernames {
			u = strings.TrimSpace(u)
			switch n := len([]rune(u)); {
			case n < 1:
				issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, "String must contain at least 1 character(s)", "usernames", i))
			case n > 255:
				issues = append(issues, errutil.TooBig(errutil.SizeString, 255, "String must contain at most 255 character(s)", "usernames", i))
			}
			usernames = append(usernames, u)
		}
	}
	issues = append(issues, lowercaseIssue(usernames, "Username must be lowercase", "usernames")...)
	roleIssues, aborted := checkRole(b.Role)
	issues = append(issues, roleIssues...)
	if !aborted {
		issues = append(issues, avhandler.CheckNamedCount(b.Count()+len(emails)+len(usernames), "Act on")...)
	}
	issues = append(issues, avhandler.CheckProjectID(b.ProjectID, "projectId")...)
	req.ids = serviceIDs(b.ActorIDs)
	req.ids.Emails = append(emails, usernames...)
	return errutil.Issues(issues...)
}

func validateRole(_ context.Context, req *roleReq) error {
	b := &req.Body
	issues := b.Check()
	roleIssues, aborted := checkRole(b.Role)
	issues = append(issues, roleIssues...)
	if !aborted {
		issues = append(issues, avhandler.CheckNamedCount(b.Count(), "Act on")...)
	}
	issues = append(issues, avhandler.CheckProjectID(b.ProjectID, "projectId")...)
	req.ids = serviceIDs(b.ActorIDs)
	return errutil.Issues(issues...)
}

func validateRevoke(_ context.Context, req *revokeReq) error {
	b := &req.Body
	issues := append(b.Check(), avhandler.CheckNamedCount(b.Count(), "Act on")...)
	issues = append(issues, avhandler.CheckProjectID(b.ProjectID, "projectId")...)
	req.ids = serviceIDs(b.ActorIDs)
	return errutil.Issues(issues...)
}

func strPtr(s string) *string { return &s }

// actorFieldsFor is auditActorFields: the member's id and name under its kind's keys.
func actorFieldsFor(ref models.Ref, name *models.Name) (userID, userName, userEmail, groupID, groupName, identityID, identityName *string) {
	var n *string
	if name != nil {
		n = strPtr(name.Name)
	}
	switch ref.Type {
	case models.TypeUser:
		userID, userName = strPtr(ref.ID), n
		if name != nil && name.Email != nil && *name.Email != "" {
			userEmail = name.Email
		}
	case models.TypeGroup:
		groupID, groupName = strPtr(ref.ID), n
	case models.TypeMachineIdentity:
		identityID, identityName = strPtr(ref.ID), n
	}
	return
}

func (h *Handler) projectFromBody(ctx context.Context, projectID *string) (*auth.Identity, string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, "", err
	}
	id, err := avhandler.RequestedProjectID(ctx, h.projects, actor, projectID, avhandler.FromBody)
	return actor, id, err
}

func (h *Handler) registerChanges(r *route.Router) {
	userOrIdentity := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[addReq, addRes]{
		Method: http.MethodPost, Path: "/", OperationID: "addAgentVaultMembers", Tags: tags,
		Description: "Give users, groups and machine identities access to an Agent Vault project, by id, email or username",
		RateLimit:   route.WriteLimit, Auth: userOrIdentity, Validate: validateAdd,
		Handler: func(ctx context.Context, req *addReq) (*addRes, error) {
			actor, projectID, err := h.projectFromBody(ctx, req.Body.ProjectID)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.Add(ctx, actor, projectID, *req.Body.Role, req.ids)
			if err != nil {
				return nil, err
			}
			out := &addRes{Members: make([]writtenRes, len(result.Members)), Skipped: make([]skippedRes, len(result.Skipped))}
			for i, m := range result.Members {
				out.Members[i] = writtenRes{m}
				uid, uname, uemail, gid, gname, iid, iname := actorFieldsFor(m.Ref, m.Name)
				h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{
					Type: audit.EventTypeAgentVaultMemberAdd,
					Metadata: audit.AgentVaultProductMemberAddEventMetadata{UserID: uid, UserName: uname, UserEmail: uemail,
						GroupID: gid, GroupName: gname, MachineIdentityID: iid, MachineIdentityName: iname, Role: m.Role},
				}})
			}
			for i, s := range result.Skipped {
				out.Skipped[i] = skippedRes{s}
			}
			return out, nil
		},
	})

	route.Register(r, route.Route[roleReq, roleRes]{
		Method: http.MethodPatch, Path: "/", OperationID: "updateAgentVaultMemberRoles", Tags: tags,
		Description: "Change the Agent Vault role of users, groups and machine identities. Name each one by ID; to add users by email or username, use Add members.",
		RateLimit:   route.WriteLimit, Auth: userOrIdentity, Validate: validateRole,
		Handler: func(ctx context.Context, req *roleReq) (*roleRes, error) {
			actor, projectID, err := h.projectFromBody(ctx, req.Body.ProjectID)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.ChangeRole(ctx, actor, projectID, *req.Body.Role, req.ids)
			if err != nil {
				return nil, err
			}
			out := &roleRes{Members: make([]writtenRes, len(result.Members)), Skipped: make([]refRes, len(result.Skipped))}
			for i, m := range result.Members {
				out.Members[i] = writtenRes{m}
				uid, uname, uemail, gid, gname, iid, iname := actorFieldsFor(m.Ref, m.Name)
				h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{
					Type: audit.EventTypeAgentVaultMemberUpdate,
					Metadata: audit.AgentVaultProductMemberUpdateEventMetadata{UserID: uid, UserName: uname, UserEmail: uemail,
						GroupID: gid, GroupName: gname, MachineIdentityID: iid, MachineIdentityName: iname, Role: m.Role},
				}})
			}
			for i, s := range result.Skipped {
				out.Skipped[i] = refRes{s.Ref}
			}
			return out, nil
		},
	})

	route.Register(r, route.Route[revokeReq, revokeRes]{
		Method: http.MethodDelete, Path: "/", OperationID: "revokeAgentVaultMembers", Tags: tags,
		Description: "Remove members from an Agent Vault project, and with them every bundle they hold",
		RateLimit:   route.WriteLimit, Auth: userOrIdentity, Validate: validateRevoke,
		Handler: func(ctx context.Context, req *revokeReq) (*revokeRes, error) {
			actor, projectID, err := h.projectFromBody(ctx, req.Body.ProjectID)
			if err != nil {
				return nil, err
			}
			result, err := h.svc.Remove(ctx, actor, projectID, req.ids)
			if err != nil {
				return nil, err
			}
			out := &revokeRes{Members: make([]refRes, len(result.Members)), Skipped: make([]refRes, len(result.Skipped))}
			for i, m := range result.Members {
				out.Members[i] = refRes{m.Ref}
				uid, uname, uemail, gid, gname, iid, iname := actorFieldsFor(m.Ref, m.Name)
				h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{
					Type: audit.EventTypeAgentVaultMemberRemove,
					Metadata: audit.AgentVaultProductMemberRemoveEventMetadata{UserID: uid, UserName: uname, UserEmail: uemail,
						GroupID: gid, GroupName: gname, MachineIdentityID: iid, MachineIdentityName: iname},
				}})
			}
			for i, s := range result.Skipped {
				out.Skipped[i] = refRes{s.Ref}
			}
			return out, nil
		},
	})
}
