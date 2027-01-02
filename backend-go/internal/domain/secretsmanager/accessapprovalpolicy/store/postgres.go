package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const policyTypeSecretAccess = "secret-access"

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

func dbErr(err error) error {
	return errutil.DatabaseErr("Find secret access approval policies").WithErrf("accessapprovalpolicy.store: %w", err)
}

func (p *Postgres) Find(ctx context.Context, f Filter) ([]*models.Policy, error) {
	reader := p.conn.Reader(pgtx.Replica)
	rows, err := reader.Query(ctx, `SELECT p.id, p.name, p."projectId", p."organizationId", p."enforcementLevel",
			p."bypassForMachineIdentities", p.constraints, p."createdAt", p."updatedAt", se."secretPath", e.id, e.name, e.slug,
			d.type, d."connectionId"::text
		FROM approval_policies p
		JOIN approval_policy_secret_environments se ON se."policyId" = p.id
		JOIN project_environments e ON e.id = se."envId" AND e."deleteAfter" IS NULL
		LEFT JOIN delegated_approval_policies d ON d."policyId" = p.id
		WHERE p.type = @type
		  AND (@policyId::text IS NULL OR p.id = @policyId::uuid)
		  AND (@projectId::text IS NULL OR p."projectId" = @projectId)
		  AND (@organizationId::uuid IS NULL OR p."organizationId" = @organizationId)
		  AND (@envId::uuid IS NULL OR se."envId" = @envId)
		ORDER BY p."createdAt", p.id, e.position, e.id`,
		pgx.NamedArgs{"type": policyTypeSecretAccess, "policyId": f.PolicyID, "projectId": f.ProjectID,
			"organizationId": f.OrganizationID, "envId": f.EnvID})
	if err != nil {
		return nil, dbErr(err)
	}
	var order []uuid.UUID
	records := map[uuid.UUID]*models.PolicyRecord{}
	for rows.Next() {
		var rec models.PolicyRecord
		var env models.Environment
		var delegatedType, delegatedConn *string
		if err := rows.Scan(&rec.ID, &rec.Name, &rec.ProjectID, &rec.OrganizationID, &rec.EnforcementLevel,
			&rec.BypassForMachineIdentities, &rec.Constraints, &rec.CreatedAt, &rec.UpdatedAt, &rec.SecretPath,
			&env.ID, &env.Name, &env.Slug, &delegatedType, &delegatedConn); err != nil {
			rows.Close()
			return nil, dbErr(err)
		}
		existing, ok := records[rec.ID]
		if !ok {
			if delegatedType != nil && delegatedConn != nil {
				rec.Delegated = &models.DelegatedApproval{Type: *delegatedType, ConnectionID: *delegatedConn}
			}
			existing = &rec
			records[rec.ID] = existing
			order = append(order, rec.ID)
		}
		existing.Environments = append(existing.Environments, env)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr(err)
	}
	if len(order) == 0 {
		return nil, nil
	}
	if err := loadReviewers(ctx, reader, order, records); err != nil {
		return nil, dbErr(err)
	}
	out := make([]*models.Policy, len(order))
	for i, id := range order {
		out[i] = models.Restore(*records[id])
	}
	return out, nil
}

func loadReviewers(ctx context.Context, reader pg.Querier, ids []uuid.UUID, records map[uuid.UUID]*models.PolicyRecord) error {
	rows, err := reader.Query(ctx, `SELECT s."policyId", s."stepNumber", s."requiredApprovals", a."userId"::text, a."groupId"::text, u.username
		FROM approval_policy_steps s
		LEFT JOIN approval_policy_step_approvers a ON a."policyStepId" = s.id
		LEFT JOIN users u ON u.id = a."userId"
		WHERE s."policyId" = ANY(@ids)
		ORDER BY s."policyId", s."stepNumber", a.id`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return err
	}
	for rows.Next() {
		var policyID uuid.UUID
		var stepNumber, required int
		var userID, groupID, username *string
		if err := rows.Scan(&policyID, &stepNumber, &required, &userID, &groupID, &username); err != nil {
			rows.Close()
			return err
		}
		rec := records[policyID]
		if n := len(rec.Steps); n == 0 || rec.Steps[n-1].StepNumber != stepNumber {
			rec.Steps = append(rec.Steps, models.Step{StepNumber: stepNumber, RequiredApprovals: required})
		}
		step := &rec.Steps[len(rec.Steps)-1]
		if approver, ok := reviewer(userID, groupID, username); ok {
			step.Approvers = append(step.Approvers, approver)
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = reader.Query(ctx, `SELECT b."policyId", b."userId"::text, b."groupId"::text, u.username
		FROM approval_policy_bypassers b
		LEFT JOIN users u ON u.id = b."userId"
		WHERE b."policyId" = ANY(@ids)
		ORDER BY b."policyId", b."createdAt", b.id`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return err
	}
	for rows.Next() {
		var policyID uuid.UUID
		var userID, groupID, username *string
		if err := rows.Scan(&policyID, &userID, &groupID, &username); err != nil {
			rows.Close()
			return err
		}
		rec := records[policyID]
		if bypasser, ok := reviewer(userID, groupID, username); ok && !contains(rec.Bypassers, bypasser) {
			rec.Bypassers = append(rec.Bypassers, bypasser)
		}
	}
	return rows.Err()
}

func reviewer(userID, groupID, username *string) (models.Approver, bool) {
	switch {
	case userID != nil:
		return models.Approver{Type: models.ApproverUser, ID: *userID, Name: username}, true
	case groupID != nil:
		return models.Approver{Type: models.ApproverGroup, ID: *groupID}, true
	}
	return models.Approver{}, false
}

func contains(list []models.Approver, a models.Approver) bool {
	for _, existing := range list {
		if existing.Type == a.Type && existing.ID == a.ID {
			return true
		}
	}
	return false
}

// FindConflict guards a write, so it reads the primary.
func (p *Postgres) FindConflict(ctx context.Context, envIDs []uuid.UUID, secretPath string, excludeID *uuid.UUID) (*Conflict, error) {
	var out Conflict
	err := p.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT p.id, se."envId"
		FROM approval_policy_secret_environments se
		JOIN approval_policies p ON p.id = se."policyId"
		WHERE p.type = @type AND se."envId" = ANY(@envIds) AND se."secretPath" = @secretPath
		  AND (@excludeId::uuid IS NULL OR p.id <> @excludeId)
		LIMIT 1`, pgx.NamedArgs{"type": policyTypeSecretAccess, "envIds": envIDs, "secretPath": secretPath, "excludeId": excludeID}).
		Scan(&out.PolicyID, &out.EnvID)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Find approval policy by env ids and secret path").WithErrf("accessapprovalpolicy.FindConflict: %w", err)
	}
	return &out, nil
}

func (p *Postgres) LockEnvironments(ctx context.Context, policyID uuid.UUID) error {
	if _, err := p.conn.Writer().Exec(ctx, `SELECT 1 FROM approval_policy_secret_environments WHERE "policyId" = @id FOR UPDATE`,
		pgx.NamedArgs{"id": policyID}); err != nil {
		return errutil.DatabaseErr("Lock approval policy secret environments").WithErrf("accessapprovalpolicy.LockEnvironments: %w", err)
	}
	return nil
}

func (p *Postgres) ReplaceEnvironments(ctx context.Context, policyID uuid.UUID, envIDs []uuid.UUID, secretPath string) error {
	w := p.conn.Writer()
	if _, err := w.Exec(ctx, `DELETE FROM approval_policy_secret_environments WHERE "policyId" = @id`, pgx.NamedArgs{"id": policyID}); err != nil {
		return dbErr(err)
	}
	if _, err := w.Exec(ctx, `INSERT INTO approval_policy_secret_environments ("policyId", "envId", "secretPath")
		SELECT @id, env, @path FROM unnest(@envIds::uuid[]) AS env`, pgx.NamedArgs{"id": policyID, "envIds": envIDs, "path": secretPath}); err != nil {
		return dbErr(err)
	}
	return nil
}
