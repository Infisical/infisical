package server

import (
	"context"
	"encoding/json"
	"slices"

	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// The organization permission subjects audit logs are guarded by (OrgPermissionSubjects).
const (
	orgSubjectAuditLogs       = "audit-logs"
	orgSubjectAuditLogStreams = "audit-log-streams"
)

// orgAuditLogRules answers what an organization role may do on the audit log subjects.
//
// TODO(port): access-control - this reads the actor's organization roles straight from the
// membership tables because the Go backend has no organization permission service yet. It covers
// the built-in roles, custom roles and group memberships; organization additional privileges and
// the SSO enforcement checks of getOrgPermission are left to that unit.
type orgAuditLogRules struct{ conn pgtx.Conn }

type orgRole struct {
	Role        string
	Permissions *string
}

func (o orgAuditLogRules) roles(ctx context.Context, actor *auth.Identity) ([]orgRole, error) {
	actorColumn, groupTable, groupActorColumn := `"actorUserId"`, "user_group_membership", `"userId"`
	if actor.Actor == auth.ActorTypeIdentity {
		actorColumn, groupTable, groupActorColumn = `"actorIdentityId"`, "identity_group_membership", `"identityId"`
	}
	rows, err := o.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT r.role, c.permissions::text
		FROM memberships m
		INNER JOIN membership_roles r ON r."membershipId" = m.id
		LEFT JOIN roles c ON c.id = r."customRoleId"
		WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgID
		  AND (m.`+actorColumn+` = @actorID OR m."actorGroupId" IN (
		        SELECT g."groupId" FROM `+groupTable+` g WHERE g.`+groupActorColumn+` = @actorID))
		  AND (r."isTemporary" IS NOT TRUE OR r."temporaryAccessEndTime" > now())`,
		pgx.NamedArgs{"orgID": actor.OrgID, "actorID": actor.ActorID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization permissions").WithErrf("orgAuditLogRules.roles: %w", err)
	}
	roles, err := pgx.CollectRows(rows, pgx.RowToStructByPos[orgRole])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load organization permissions").WithErrf("orgAuditLogRules.roles scan: %w", err)
	}
	return roles, nil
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
