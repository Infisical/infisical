//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/store"
	secretchangerequesttest "github.com/infisical/api/internal/domain/secretsmanager/secretchangerequest/testing"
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
	policyIDs := [2]string{uuid.NewString(), uuid.NewString()}
	for _, id := range policyIDs {
		exec(t, db, `INSERT INTO approval_policies (id, "projectId", "organizationId", type, name, conditions, constraints)
			VALUES ($1, $2, $3, 'secret-change', 'p', '{}', '{}')`, id, projectID, orgID)
	}
	userIDs := [2]string{uuid.NewString(), uuid.NewString()}
	for _, id := range userIDs {
		exec(t, db, `INSERT INTO users (id, username) VALUES ($1, $2)`, id, "u-"+id)
	}
	envID, folderID := uuid.NewString(), uuid.NewString()
	exec(t, db, `INSERT INTO project_environments (id, name, slug, position, "projectId") VALUES ($1, 'Dev', 'dev', 1, $2)`, envID, projectID)
	exec(t, db, `INSERT INTO secret_folders (id, name, "envId") VALUES ($1, 'root', $2)`, folderID, envID)

	q := db.Primary()
	secretchangerequesttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), secretchangerequesttest.Fixtures{
		ProjectID: projectID, PolicyIDs: policyIDs, UserIDs: userIDs,
		Seed: func(ctx context.Context, r secretchangerequesttest.Request) error {
			if _, err := q.Exec(ctx, `INSERT INTO approval_requests (id, "projectId", "organizationId", "policyId", "requesterId",
				"requesterName", "requesterEmail", type, status, "currentStep", "requestData")
				VALUES ($1, $2, $3, $4, $5, 'u', 'u@example.com', 'secret-change', $6, 1, '{}')`, r.ID, r.ProjectID, orgID, r.PolicyID, r.RequesterID,
				string(r.Status)); err != nil {
				return err
			}
			if _, err := q.Exec(ctx, `INSERT INTO secret_change_requests ("approvalRequestId", "folderId", slug)
				VALUES ($1, $2, $3)`, r.ID, folderID, "cr-"+r.ID[:8]); err != nil {
				return err
			}
			for _, approverID := range r.ApproverIDs {
				var stepID string
				if err := q.QueryRow(ctx, `INSERT INTO approval_request_steps ("requestId", "stepNumber", status, "requiredApprovals")
					VALUES ($1, 1, 'in-progress', 1) RETURNING id::text`, r.ID).Scan(&stepID); err != nil {
					return err
				}
				if _, err := q.Exec(ctx, `INSERT INTO approval_request_step_eligible_approvers ("stepId", "userId") VALUES ($1, $2)`,
					stepID, approverID); err != nil {
					return err
				}
			}
			return nil
		},
	})
}
