package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const policyTypeSecretChange = "secret-change"

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

const selectPolicies = `SELECT p.id, p.name, p."projectId", p."organizationId", p."enforcementLevel",
	p."bypassForMachineIdentities", p.constraints, p."createdAt", p."updatedAt", e.id, e.name, e.slug, se."secretPath"
	FROM approval_policies p
	JOIN approval_policy_secret_environments se ON se."policyId" = p.id
	JOIN project_environments e ON e.id = se."envId" AND e."deleteAfter" IS NULL
	WHERE p.type = @type
	  AND (@policyId::text IS NULL OR p.id = @policyId::uuid)
	  AND (@projectId::text IS NULL OR p."projectId" = @projectId)
	  AND (@organizationId::uuid IS NULL OR p."organizationId" = @organizationId)
	  AND (@envId::uuid IS NULL OR se."envId" = @envId)
	ORDER BY p."createdAt", p.id, e.position`

func dbErr(err error) error {
	return errutil.DatabaseErr("findSecretChangePolicies").WithErrf("secretchangepolicy.Find: %w", err)
}

func (p *Postgres) Find(ctx context.Context, f Filter) ([]*models.Policy, error) {
	reader := p.conn.Reader(pgtx.Replica)
	rows, err := reader.Query(ctx, selectPolicies, pgx.NamedArgs{"type": policyTypeSecretChange, "policyId": f.PolicyID,
		"projectId": f.ProjectID, "organizationId": f.OrganizationID, "envId": f.EnvID})
	if err != nil {
		return nil, dbErr(err)
	}
	var order []uuid.UUID
	records := map[uuid.UUID]*models.PolicyRecord{}
	for rows.Next() {
		var rec models.PolicyRecord
		var env models.GovernedEnvironment
		if err := rows.Scan(&rec.ID, &rec.Name, &rec.ProjectID, &rec.OrganizationID, &rec.EnforcementLevel,
			&rec.BypassForMachineIdentities, &rec.Constraints, &rec.CreatedAt, &rec.UpdatedAt,
			&env.ID, &env.Name, &env.Slug, &env.SecretPath); err != nil {
			rows.Close()
			return nil, dbErr(err)
		}
		existing, ok := records[rec.ID]
		if !ok {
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
	if err := p.loadApprovers(ctx, reader, order, records); err != nil {
		return nil, dbErr(err)
	}
	out := make([]*models.Policy, len(order))
	for i, id := range order {
		out[i] = models.Restore(*records[id])
	}
	return out, nil
}

func (p *Postgres) loadApprovers(ctx context.Context, reader pg.Querier, ids []uuid.UUID, records map[uuid.UUID]*models.PolicyRecord) error {
	rows, err := reader.Query(ctx, `SELECT s."policyId", s."requiredApprovals", a."userId", a."groupId", u.username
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
		var required int
		var userID, groupID *uuid.UUID
		var username *string
		if err := rows.Scan(&policyID, &required, &userID, &groupID, &username); err != nil {
			rows.Close()
			return err
		}
		rec := records[policyID]
		if rec.RequiredApprovals == nil {
			rec.RequiredApprovals = &required
		}
		rec.Approvers = appendApprover(rec.Approvers, userID, groupID, username)
		if userID != nil {
			rec.UserApproverIDs = appendUnique(rec.UserApproverIDs, userID.String())
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}

	rows, err = reader.Query(ctx, `SELECT s."policyId", m."userId"
		FROM approval_policy_steps s
		JOIN approval_policy_step_approvers a ON a."policyStepId" = s.id
		JOIN user_group_membership m ON m."groupId" = a."groupId"
		WHERE s."policyId" = ANY(@ids)
		ORDER BY s."policyId", s."stepNumber", a.id, m."userId"`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return err
	}
	for rows.Next() {
		var policyID, userID uuid.UUID
		if err := rows.Scan(&policyID, &userID); err != nil {
			rows.Close()
			return err
		}
		rec := records[policyID]
		rec.UserApproverIDs = appendUnique(rec.UserApproverIDs, userID.String())
	}
	if err := rows.Err(); err != nil {
		return err
	}

	rows, err = reader.Query(ctx, `SELECT b."policyId", b."userId", b."groupId", u.username
		FROM approval_policy_bypassers b
		LEFT JOIN users u ON u.id = b."userId"
		WHERE b."policyId" = ANY(@ids)
		ORDER BY b."policyId", b."createdAt", b.id`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return err
	}
	for rows.Next() {
		var policyID uuid.UUID
		var userID, groupID *uuid.UUID
		var username *string
		if err := rows.Scan(&policyID, &userID, &groupID, &username); err != nil {
			rows.Close()
			return err
		}
		rec := records[policyID]
		rec.Bypassers = appendApprover(rec.Bypassers, userID, groupID, username)
	}
	return rows.Err()
}

func appendApprover(list []models.Approver, userID, groupID *uuid.UUID, username *string) []models.Approver {
	var next models.Approver
	switch {
	case userID != nil:
		next = models.Approver{Type: models.ApproverUser, ID: userID.String(), Username: username}
	case groupID != nil:
		next = models.Approver{Type: models.ApproverGroup, ID: groupID.String()}
	default:
		return list
	}
	for _, a := range list {
		if a.Type == next.Type && a.ID == next.ID {
			return list
		}
	}
	return append(list, next)
}

func appendUnique(list []string, id string) []string {
	for _, existing := range list {
		if existing == id {
			return list
		}
	}
	return append(list, id)
}

func (p *Postgres) FindForPath(ctx context.Context, envIDs []uuid.UUID, secretPath string, excludeID *uuid.UUID) (*models.Policy, error) {
	rows, err := p.conn.Reader(pgtx.Primary).Query(ctx, `SELECT DISTINCT p.id, se."secretPath"
		FROM approval_policies p
		JOIN approval_policy_secret_environments se ON se."policyId" = p.id
		JOIN project_environments e ON e.id = se."envId" AND e."deleteAfter" IS NULL
		WHERE p.type = @type AND se."envId" = ANY(@envIds) AND (@excludeId::uuid IS NULL OR p.id <> @excludeId)`,
		pgx.NamedArgs{"type": policyTypeSecretChange, "envIds": envIDs, "excludeId": excludeID})
	if err != nil {
		return nil, dbErr(err)
	}
	wanted := models.CanonicalizePattern(secretPath)
	var match *string
	for rows.Next() {
		var id uuid.UUID
		var stored string
		if err := rows.Scan(&id, &stored); err != nil {
			rows.Close()
			return nil, dbErr(err)
		}
		if match == nil && models.CanonicalizePattern(stored) == wanted {
			s := id.String()
			match = &s
		}
	}
	if err := rows.Err(); err != nil || match == nil {
		if err != nil {
			return nil, dbErr(err)
		}
		return nil, nil
	}
	found, err := p.Find(ctx, Filter{PolicyID: match})
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

func (p *Postgres) CountPoliciesByEnvIDs(ctx context.Context, envIDs []uuid.UUID) (map[uuid.UUID]int, error) {
	rows, err := p.conn.Reader(pgtx.Primary).Query(ctx, `SELECT "envId", count(DISTINCT "policyId")
		FROM approval_policy_secret_environments WHERE "envId" = ANY(@envIds) GROUP BY "envId"`, pgx.NamedArgs{"envIds": envIDs})
	if err != nil {
		return nil, dbErr(err)
	}
	out := map[uuid.UUID]int{}
	for rows.Next() {
		var id uuid.UUID
		var n int
		if err := rows.Scan(&id, &n); err != nil {
			rows.Close()
			return nil, dbErr(err)
		}
		out[id] = n
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr(err)
	}
	return out, nil
}

func (p *Postgres) ReplacePlacements(ctx context.Context, policyID uuid.UUID, placements []Placement) error {
	w := p.conn.Writer()
	if _, err := w.Exec(ctx, `DELETE FROM approval_policy_secret_environments WHERE "policyId" = @id`, pgx.NamedArgs{"id": policyID}); err != nil {
		return dbErr(err)
	}
	for _, pl := range placements {
		if _, err := w.Exec(ctx, `INSERT INTO approval_policy_secret_environments ("policyId", "envId", "secretPath") VALUES (@id, @envId, @path)`,
			pgx.NamedArgs{"id": policyID, "envId": pl.EnvID, "path": pl.SecretPath}); err != nil {
			return dbErr(err)
		}
	}
	return nil
}
