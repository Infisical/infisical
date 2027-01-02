package store

import (
	"context"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type ProjectCleanup struct{ conn pgtx.Conn }

func NewProjectCleanup(conn pgtx.Conn) *ProjectCleanup { return &ProjectCleanup{conn: conn} }

func (s *ProjectCleanup) AssertNotApprover(ctx context.Context, projectID string, groupID uuid.UUID) error {
	// TODO(port): approvals — query the policy lifecycle service for blocking approver assignments.
	args := pgx.NamedArgs{"projectId": projectID, "groupId": groupID}
	const policies = `
		SELECT DISTINCT p.name FROM approval_policies p
		JOIN approval_policy_steps ps ON ps."policyId" = p.id
		JOIN approval_policy_step_approvers a ON a."policyStepId" = ps.id
		WHERE p."projectId" = @projectId AND a."groupId" = @groupId AND p.type = @type
		ORDER BY p.name`
	for _, policy := range []struct{ kind, label string }{{"secret-access", "access approval"}, {"secret-change", "secret approval"}} {
		args["type"] = policy.kind
		names, err := s.approverNames(ctx, policies, args)
		if err != nil {
			return err
		}
		if len(names) > 0 {
			noun := "policy"
			if len(names) > 1 {
				noun = "policies"
			}
			return errutil.BadRequest("Cannot remove group from project: group is an approver in %s %s: %s", policy.label, noun, strings.Join(names, ", "))
		}
	}
	delete(args, "type")
	slugs, err := s.approverNames(ctx, `
		SELECT DISTINCT c.slug FROM approval_requests r
		JOIN approval_request_steps rs ON rs."requestId" = r.id
		JOIN approval_request_step_eligible_approvers a ON a."stepId" = rs.id
		JOIN secret_change_requests c ON c."approvalRequestId" = r.id
		WHERE r."projectId" = @projectId AND a."groupId" = @groupId AND r.type = 'secret-change' AND r.status = 'open'
		ORDER BY c.slug`, args)
	if err != nil {
		return err
	}
	if len(slugs) == 0 {
		return nil
	}
	noun := "request"
	if len(slugs) > 1 {
		noun = "requests"
	}
	return errutil.BadRequest("Cannot remove group from project: group is an approver on open secret approval %s: %s", noun, strings.Join(slugs, ", "))
}

func (s *ProjectCleanup) approverNames(ctx context.Context, query string, args pgx.NamedArgs) ([]string, error) {
	// This check protects a removal, so a replica could miss a new policy.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, query, args)
	if err != nil {
		return nil, listErr("AssertNotApprover", err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, listErr("AssertNotApprover", err)
	}
	return names, nil
}

func (s *ProjectCleanup) DropOrphanedProjectPrivileges(ctx context.Context, projectID string, groupID uuid.UUID) error {
	// TODO(port): additional-privilege — remove direct privileges for actors no longer in the project.
	_, err := s.conn.Writer().Exec(ctx, `
		DELETE FROM additional_privileges p WHERE p."projectId" = @projectId AND (
			(EXISTS (SELECT 1 FROM identity_group_membership own WHERE own."groupId" = @groupId AND own."identityId" = p."actorIdentityId")
			 AND NOT EXISTS (
				SELECT 1 FROM memberships m
				LEFT JOIN identity_group_membership gm ON gm."groupId" = m."actorGroupId" AND gm."identityId" = p."actorIdentityId"
				WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND (m."actorIdentityId" = p."actorIdentityId" OR gm.id IS NOT NULL)))
			OR
			(EXISTS (SELECT 1 FROM user_group_membership own WHERE own."groupId" = @groupId AND own."userId" = p."actorUserId")
			 AND NOT EXISTS (
				SELECT 1 FROM memberships m
				LEFT JOIN user_group_membership gm ON gm."groupId" = m."actorGroupId" AND gm."userId" = p."actorUserId"
				WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND (m."actorUserId" = p."actorUserId" OR gm.id IS NOT NULL)))
		)`, pgx.NamedArgs{"projectId": projectID, "groupId": groupID})
	if err != nil {
		return listErr("DropOrphanedProjectPrivileges", err)
	}
	return nil
}
