//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/store"
	secretchangepolicytest "github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/testing"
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
	var orgID uuid.UUID
	if err := db.Primary().QueryRow(t.Context(), `SELECT "orgId" FROM projects WHERE id = $1`, projectID).Scan(&orgID); err != nil {
		t.Fatal(err)
	}
	fx := secretchangepolicytest.Fixtures{ProjectID: projectID, OrgID: orgID, Username: "jane-" + uuid.NewString()[:8],
		UserID: uuid.NewString(), GroupID: uuid.NewString(), GroupMemberID: uuid.NewString()}
	for i := range fx.Envs {
		fx.Envs[i] = models.Environment{ID: uuid.New(), Name: "Env", Slug: "env-" + uuid.NewString()[:6]}
		exec(t, db, `INSERT INTO project_environments (id, name, slug, "projectId", position) VALUES ($1, $2, $3, $4, $5)`,
			fx.Envs[i].ID, fx.Envs[i].Name, fx.Envs[i].Slug, projectID, i+1)
	}
	deleted := uuid.New()
	exec(t, db, `INSERT INTO project_environments (id, name, slug, "projectId", position, "deleteAfter") VALUES ($1, 'Gone', $2, $3, 9, now())`,
		deleted, "gone-"+uuid.NewString()[:6], projectID)
	exec(t, db, `INSERT INTO users (id, username) VALUES ($1, $2)`, fx.UserID, fx.Username)
	exec(t, db, `INSERT INTO users (id, username) VALUES ($1, $2)`, fx.GroupMemberID, "member-"+uuid.NewString()[:8])
	exec(t, db, `INSERT INTO groups (id, "orgId", name, slug) VALUES ($1, $2, 'g', $3)`, fx.GroupID, orgID, "g-"+uuid.NewString()[:8])
	exec(t, db, `INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2)`, fx.GroupMemberID, fx.GroupID)

	fx.Seed = func(ctx context.Context, rec models.PolicyRecord) error {
		q := db.Primary()
		if _, err := q.Exec(ctx, `INSERT INTO approval_policies (id, "projectId", "organizationId", type, name, conditions, constraints,
			"bypassForMachineIdentities", "enforcementLevel", "createdAt", "updatedAt")
			VALUES ($1, $2, $3, 'secret-change', $4, '[]', $5, $6, $7, $8, $9)`, rec.ID, rec.ProjectID, rec.OrganizationID, rec.Name,
			rec.Constraints, rec.BypassForMachineIdentities, rec.EnforcementLevel, rec.CreatedAt, rec.UpdatedAt); err != nil {
			return err
		}
		envs := append(rec.Environments, models.GovernedEnvironment{Environment: models.Environment{ID: deleted}, SecretPath: "/"})
		for _, env := range envs {
			if _, err := q.Exec(ctx, `INSERT INTO approval_policy_secret_environments ("policyId", "envId", "secretPath") VALUES ($1, $2, $3)`,
				rec.ID, env.ID, env.SecretPath); err != nil {
				return err
			}
		}
		stepID := uuid.New()
		if _, err := q.Exec(ctx, `INSERT INTO approval_policy_steps (id, "policyId", "stepNumber", "requiredApprovals") VALUES ($1, $2, 1, $3)`,
			stepID, rec.ID, *rec.RequiredApprovals); err != nil {
			return err
		}
		insertApprover := func(table, parentCol string, parentID uuid.UUID, a models.Approver) error {
			column := `"userId"`
			if a.Type == models.ApproverGroup {
				column = `"groupId"`
			}
			_, err := q.Exec(ctx, `INSERT INTO `+table+` ("`+parentCol+`", `+column+`) VALUES ($1, $2)`, parentID, a.ID)
			return err
		}
		for _, a := range rec.Approvers {
			if err := insertApprover("approval_policy_step_approvers", "policyStepId", stepID, a); err != nil {
				return err
			}
		}
		for _, a := range rec.Bypassers {
			if err := insertApprover("approval_policy_bypassers", "policyId", rec.ID, a); err != nil {
				return err
			}
		}
		return nil
	}
	secretchangepolicytest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), fx)

	if _, err := store.NewPostgres(pgtx.PoolConn(db)).Find(t.Context(), store.Filter{PolicyID: new(string)}); err == nil {
		t.Fatal("a malformed policy id is rejected by Postgres, as in TS")
	}
}
