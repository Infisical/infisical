package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/secretvalidationrule/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

const selectRules = `SELECT r.id, r.name, r.description, r."projectId", r."secretPath", r.type, r."encryptedInputs",
	r."isActive", r."createdAt", r."updatedAt", e.id, e.name, e.slug
	FROM secret_validation_rules r
	JOIN projects p ON p.id = r."projectId"
	LEFT JOIN project_environments e ON e.id = r."envId"
	WHERE p."deleteAfter" IS NULL`

func scan(row pgx.Row) (*models.Rule, error) {
	var rec models.RuleRecord
	var kind string
	var envID *uuid.UUID
	var envName, envSlug *string
	err := row.Scan(&rec.ID, &rec.Name, &rec.Description, &rec.ProjectID, &rec.SecretPath, &kind, &rec.EncryptedInputs,
		&rec.IsActive, &rec.CreatedAt, &rec.UpdatedAt, &envID, &envName, &envSlug)
	if err != nil {
		return nil, err
	}
	rec.Type = models.Type(kind)
	if envID != nil {
		rec.Environment = &models.Environment{ID: *envID, Name: *envName, Slug: *envSlug}
	}
	return models.RestoreRule(rec), nil
}

func one(row pgx.Row, what string) (*models.Rule, error) {
	rule, err := scan(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("%s - Secret Validation Rule", what).WithErrf("secretvalidationrule.%s: %w", what, err)
	}
	return rule, nil
}

func (p *Postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Rule, error) {
	return one(p.conn.Reader(pgtx.Replica).QueryRow(ctx, selectRules+` AND r.id = @id`, pgx.NamedArgs{"id": id}), "Find One")
}

func (p *Postgres) List(ctx context.Context, f Filter) ([]*models.Rule, error) {
	query := selectRules + ` AND r."projectId" = @projectId`
	args := pgx.NamedArgs{"projectId": f.ProjectID}
	if f.Type != nil {
		query += ` AND r.type = @type`
		args["type"] = string(*f.Type)
	}
	if f.ActiveOnly {
		query += ` AND r."isActive" = true`
	}
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, query+` ORDER BY r."createdAt"`, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Find - Secret Validation Rule").WithErrf("secretvalidationrule.List: %w", err)
	}
	rules, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*models.Rule, error) { return scan(row) })
	if err != nil {
		return nil, errutil.DatabaseErr("Find - Secret Validation Rule").WithErrf("secretvalidationrule.List: %w", err)
	}
	return rules, nil
}

func (p *Postgres) CountInEnv(ctx context.Context, projectID string, envID *uuid.UUID) (int, error) {
	var n int
	// Counted on the primary: the count guards the insert that follows.
	err := p.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(DISTINCT id) FROM secret_validation_rules
		WHERE "projectId" = @projectId AND "envId" IS NOT DISTINCT FROM @envId`,
		pgx.NamedArgs{"projectId": projectID, "envId": envID}).Scan(&n)
	if err != nil {
		return 0, errutil.DatabaseErr("Find - Secret Validation Rule").WithErrf("secretvalidationrule.CountInEnv: %w", err)
	}
	return n, nil
}

func (p *Postgres) Create(ctx context.Context, r NewRule) (*models.Rule, error) {
	var id uuid.UUID
	err := p.conn.Writer().QueryRow(ctx, `INSERT INTO secret_validation_rules
		(name, description, "projectId", "envId", "secretPath", type, "isActive", "encryptedInputs")
		VALUES (@name, @description, @projectId, @envId, @secretPath, @type, @isActive, @encryptedInputs) RETURNING id`,
		pgx.NamedArgs{"name": r.Name, "description": r.Description, "projectId": r.ProjectID, "envId": r.EnvID,
			"secretPath": r.SecretPath, "type": string(r.Type), "isActive": r.IsActive, "encryptedInputs": r.EncryptedInputs}).Scan(&id)
	if err != nil {
		return nil, errutil.DatabaseErr("Create").WithErrf("secretvalidationrule.Create: %w", err)
	}
	return one(p.conn.Writer().QueryRow(ctx, selectRules+` AND r.id = @id`, pgx.NamedArgs{"id": id}), "Find One")
}

func (p *Postgres) Update(ctx context.Context, id uuid.UUID, patch Patch) (*models.Rule, error) {
	set := `"updatedAt" = now(), "encryptedInputs" = @encryptedInputs`
	args := pgx.NamedArgs{"id": id, "encryptedInputs": patch.EncryptedInputs}
	if patch.Name != nil {
		set += `, name = @name`
		args["name"] = *patch.Name
	}
	if patch.Description != nil {
		set += `, description = @description`
		args["description"] = *patch.Description
	}
	if patch.SetEnv {
		set += `, "envId" = @envId`
		args["envId"] = patch.EnvID
	}
	if patch.SecretPath != nil {
		set += `, "secretPath" = @secretPath`
		args["secretPath"] = *patch.SecretPath
	}
	if patch.IsActive != nil {
		set += `, "isActive" = @isActive`
		args["isActive"] = *patch.IsActive
	}
	if _, err := p.conn.Writer().Exec(ctx, `UPDATE secret_validation_rules SET `+set+` WHERE id = @id`, args); err != nil {
		return nil, errutil.DatabaseErr("Update by id").WithErrf("secretvalidationrule.Update(%s): %w", id, err)
	}
	return one(p.conn.Writer().QueryRow(ctx, selectRules+` AND r.id = @id`, pgx.NamedArgs{"id": id}), "Find One")
}

func (p *Postgres) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := p.conn.Writer().Exec(ctx, `DELETE FROM secret_validation_rules WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return errutil.DatabaseErr("Delete by id").WithErrf("secretvalidationrule.Delete(%s): %w", id, err)
	}
	return nil
}
