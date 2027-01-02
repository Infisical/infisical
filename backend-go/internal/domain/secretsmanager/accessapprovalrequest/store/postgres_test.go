//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/store"
	accessapprovalrequesttest "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalrequest/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func exec(t *testing.T, db pg.DB, sql string, args ...any) {
	t.Helper()
	if _, err := db.Primary().Exec(t.Context(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	projectID := pgtest.NewProject(t, db)
	var orgID string
	if err := db.Primary().QueryRow(t.Context(), `SELECT "orgId"::text FROM projects WHERE id = $1`, projectID).Scan(&orgID); err != nil {
		t.Fatal(err)
	}
	policyID := uuid.NewString()
	exec(t, db, `INSERT INTO approval_policies (id, "projectId", "organizationId", type, name, conditions, constraints)
		VALUES ($1, $2, $3, 'secret-access', 'p', '{}', '{}')`, policyID, projectID, orgID)
	users := [2]models.User{
		{ID: uuid.NewString(), Username: "jane-" + uuid.NewString()[:8], Email: new(string), FirstName: new(string)},
		{ID: uuid.NewString(), Username: "john-" + uuid.NewString()[:8]},
	}
	for _, u := range users {
		exec(t, db, `INSERT INTO users (id, username, email, "firstName", "lastName") VALUES ($1, $2, $3, $4, $5)`,
			u.ID, u.Username, u.Email, u.FirstName, u.LastName)
	}
	groupID := uuid.NewString()
	exec(t, db, `INSERT INTO groups (id, "orgId", name, slug) VALUES ($1, $2, 'g', $3)`, groupID, orgID, "g-"+uuid.NewString()[:8])

	q := db.Primary()
	accessapprovalrequesttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), accessapprovalrequesttest.Fixtures{
		ProjectID: projectID, OrgID: orgID, PolicyID: policyID, Users: users, GroupID: groupID,
		SeedRequest: func(ctx context.Context, r models.Request) error {
			_, err := q.Exec(ctx, `INSERT INTO approval_requests (id, "projectId", "organizationId", "policyId", "requesterId",
				"requesterName", "requesterEmail", type, status, justification, "currentStep", "requestData", "expiresAt", "createdAt", "updatedAt")
				VALUES ($1, $2, $3, $4, $5, $6, $7, 'secret-access', $8, $9, $10, $11, $12, $13, $14)`, r.ID, r.ProjectID, r.OrganizationID,
				r.PolicyID, r.RequesterID, r.RequesterName, r.RequesterEmail, r.Status, r.Justification, r.CurrentStep, r.RequestData,
				r.ExpiresAt, r.CreatedAt, r.UpdatedAt)
			return err
		},
		SeedGrant: func(ctx context.Context, projectID string, g models.Grant) error {
			_, err := q.Exec(ctx, `INSERT INTO approval_request_grants (id, "projectId", "requestId", status, type, attributes,
				"revokedByUserId", "revokedAt", "createdAt", "isBreakGlass", "bypassReason")
				VALUES ($1, $2, $3, $4, 'secret-access', '{}', $5, $6, $7, $8, $9)`, g.ID, projectID, g.RequestID, g.Status,
				g.RevokedByUserID, g.RevokedAt, g.CreatedAt, g.IsBreakGlass, g.BypassReason)
			return err
		},
		SeedApproval: func(ctx context.Context, a models.Approval) error {
			var stepID string
			err := q.QueryRow(ctx, `INSERT INTO approval_request_steps ("requestId", "stepNumber", status, "requiredApprovals")
				VALUES ($1, 1, 'in-progress', 1) RETURNING id::text`, a.RequestID).Scan(&stepID)
			if err != nil {
				return err
			}
			_, err = q.Exec(ctx, `INSERT INTO approval_request_approvals ("stepId", "approverUserId", decision, "createdAt")
				VALUES ($1, $2, $3, $4)`, stepID, a.ApproverUserID, a.Decision, a.CreatedAt)
			return err
		},
		SeedPrivilege: func(ctx context.Context, p models.Privilege) error {
			_, err := q.Exec(ctx, `INSERT INTO additional_privileges (id, name, "grantId", "actorUserId", "projectId", "isTemporary",
				"temporaryMode", "temporaryRange", "temporaryAccessStartTime", "temporaryAccessEndTime", permissions)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, p.ID, "priv-"+p.ID[:8], p.GrantID, p.ActorUserID, p.ProjectID,
				p.IsTemporary, p.TemporaryMode, p.TemporaryRange, p.TemporaryAccessStartTime, p.TemporaryAccessEndTime, p.Permissions)
			return err
		},
		SeedGroupMember: func(ctx context.Context, m models.GroupMember) error {
			_, err := q.Exec(ctx, `INSERT INTO user_group_membership ("groupId", "userId") VALUES ($1, $2)`, m.GroupID, m.UserID)
			return err
		},
		SeedOrgMembership: func(ctx context.Context, orgID string, m models.OrgMembership) error {
			_, err := q.Exec(ctx, `INSERT INTO memberships (scope, "actorUserId", "scopeOrgId", "isActive") VALUES ('organization', $1, $2, $3)`,
				m.UserID, orgID, m.IsActive)
			return err
		},
	})
}
