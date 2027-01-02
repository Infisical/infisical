package server

import (
	"context"
	"encoding/json"
	"slices"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"

	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
)

// The organization permission subjects audit logs are guarded by (OrgPermissionSubjects).
const (
	orgSubjectAuditLogs       = "audit-logs"
	orgSubjectAuditLogStreams = "audit-log-streams"
)

// orgAuditLogRules answers what an actor's organization grants allow on the audit log subjects.
type orgAuditLogRules struct{ permission *permission.Service }

type orgRole = permission.OrgGrant

func (o orgAuditLogRules) roles(ctx context.Context, actor *auth.Identity) ([]orgRole, error) {
	grants, _, err := o.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, uuid.UUID(actor.OrgID))
	return grants, err
}

// can applies the CASL rule order: the last rule that matches decides.
func orgRolesCan(roles []orgRole, action, subject string) bool {
	allowed := false
	for _, role := range roles {
		switch role.Role {
		case "admin":
			allowed = true
		case "member":
			if action == "read" {
				allowed = true
			}
		case "custom":
			if role.Permissions == nil {
				continue
			}
			var packed []gocasl.PackedRule
			if err := json.Unmarshal([]byte(*role.Permissions), &packed); err != nil {
				continue
			}
			for _, rule := range gocasl.UnpackRules(packed) {
				matchesAction := slices.Contains([]string(rule.Action), action) || slices.Contains([]string(rule.Action), "manage")
				matchesSubject := slices.Contains([]string(rule.Subject), subject) || slices.Contains([]string(rule.Subject), "all")
				if matchesAction && matchesSubject {
					allowed = !rule.Inverted
				}
			}
		}
	}
	return allowed
}

func (o orgAuditLogRules) assert(ctx context.Context, actor *auth.Identity, action, subject string) error {
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return errutil.BadRequest("Invalid actor provided").WithName("Get permission")
	}
	roles, err := o.roles(ctx, actor)
	if err != nil {
		return err
	}
	if len(roles) == 0 {
		return errutil.Forbidden(
			"You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.",
			actor.OrgID, actor.Actor)
	}
	if !orgRolesCan(roles, action, subject) {
		refusal := errutil.Forbidden("You are not allowed to %s on %s", action, subject).WithName("PermissionDenied")
		return auditlog.Denied(refusal, auditlog.Denial{Action: action, Subject: subject})
	}
	return nil
}
