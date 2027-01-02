package store

import (
	"context"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accessstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Removals interface {
	DeleteMembers(ctx context.Context, ids []uuid.UUID) error
	HasGroupProjectAccess(ctx context.Context, projectID string, userID uuid.UUID) (bool, error)
}

func (s *postgres) DeleteMembers(ctx context.Context, ids []uuid.UUID) error {
	return accessstore.NewMembershipsPostgres(s.conn).DeleteByIDs(ctx, ids)
}

const viaGroupSQL = `SELECT 1 FROM user_group_membership gm
	JOIN memberships m ON m."actorGroupId" = gm."groupId"
	WHERE gm."userId" = @userId AND m.scope = 'project' AND m."scopeProjectId" = @projectId`

func (s *postgres) HasGroupProjectAccess(ctx context.Context, projectID string, userID uuid.UUID) (bool, error) {
	var found bool
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT EXISTS(`+viaGroupSQL+`)`,
		pgx.NamedArgs{"projectId": projectID, "userId": userID}).Scan(&found)
	if err != nil {
		return false, queryErr("HasGroupProjectAccess", err)
	}
	return found, nil
}

type RemovalCleanup struct{ conn pgtx.Conn }

func NewRemovalCleanup(conn pgtx.Conn) *RemovalCleanup { return &RemovalCleanup{conn: conn} }

func (s *RemovalCleanup) DeleteResourceMemberships(ctx context.Context, projectID string, users []uuid.UUID) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM memberships WHERE scope = 'resource'
		AND "scopeProjectId" = @projectId AND "actorUserId" = ANY(@users::uuid[])`,
		pgx.NamedArgs{"projectId": projectID, "users": users})
	if err != nil {
		return queryErr("DeleteResourceMemberships", err)
	}
	return nil
}

func (s *RemovalCleanup) ClearProjectAccessRequests(ctx context.Context, projectID string, users []uuid.UUID) error {
	// TODO(port): project-access-requests — delegate to the request service.
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM project_access_requests WHERE "projectId" = @projectId AND "requesterUserId" = ANY(@users::uuid[])`,
		pgx.NamedArgs{"projectId": projectID, "users": users})
	if err != nil {
		return queryErr("ClearProjectAccessRequests", err)
	}
	return nil
}

func (s *RemovalCleanup) AssertNotApprovers(ctx context.Context, projectID string, users []uuid.UUID, action string) error {
	// TODO(port): approvals — delegate to approval policy and request lookups.
	const policies = `SELECT DISTINCT p.name FROM approval_policies p
		JOIN approval_policy_steps ps ON ps."policyId" = p.id
		JOIN approval_policy_step_approvers a ON a."policyStepId" = ps.id
		WHERE p."projectId" = @projectId AND a."userId" = ANY(@users::uuid[]) AND p.type = @kind
		ORDER BY p.name`
	const requests = `SELECT DISTINCT c.slug FROM approval_requests r
		JOIN approval_request_steps rs ON rs."requestId" = r.id
		JOIN approval_request_step_eligible_approvers a ON a."stepId" = rs.id
		JOIN secret_change_requests c ON c."approvalRequestId" = r.id
		WHERE r."projectId" = @projectId AND a."userId" = ANY(@users::uuid[]) AND r.type = @kind AND r.status = 'open'
		ORDER BY c.slug`
	for _, check := range []struct{ sql, kind, message, singular, plural string }{
		{policies, "secret-access", "in access approval", "policy", "policies"},
		{policies, "secret-change", "in secret approval", "policy", "policies"},
		{requests, "secret-change", "on open secret approval", "request", "requests"},
	} {
		// An approval assignment should block removal even while a replica is behind.
		rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, check.sql, pgx.NamedArgs{"projectId": projectID, "users": users, "kind": check.kind})
		if err != nil {
			return queryErr("AssertNotApprovers", err)
		}
		names, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return queryErr("AssertNotApprovers", err)
		}
		if len(names) > 0 {
			noun := check.singular
			if len(names) > 1 {
				noun = check.plural
			}
			return errutil.BadRequest("%s: user is an approver %s %s: %s", action, check.message, noun, strings.Join(names, ", "))
		}
	}
	return nil
}

func (s *RemovalCleanup) DeleteSecretReminders(ctx context.Context, projectID string, users []uuid.UUID) error {
	// TODO(port): secret-reminders — delegate transactional recipient cleanup.
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM secret_reminder_recipients WHERE "projectId" = @projectId AND "userId" = ANY(@users::uuid[])`,
		pgx.NamedArgs{"projectId": projectID, "users": users})
	if err != nil {
		return queryErr("DeleteSecretReminders", err)
	}
	return nil
}

func (s *RemovalCleanup) DeleteDirectProjectKeys(ctx context.Context, projectID string, users []uuid.UUID) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM project_keys pk
		WHERE pk."projectId" = @projectId AND pk."receiverId" = ANY(@users::uuid[])
		  AND NOT EXISTS (SELECT 1 FROM user_group_membership gm JOIN memberships m
		    ON m."actorGroupId" = gm."groupId" AND m.scope = 'project' AND m."scopeProjectId" = @projectId
		    WHERE gm."userId" = pk."receiverId")`, pgx.NamedArgs{"projectId": projectID, "users": users})
	if err != nil {
		return queryErr("DeleteDirectProjectKeys", err)
	}
	return nil
}
