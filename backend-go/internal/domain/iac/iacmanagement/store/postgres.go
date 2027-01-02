package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const uniqueViolation = "23505"

// NewPostgres returns every IaC store bound to conn.
func NewPostgres(conn pgtx.Conn) Stores {
	return Stores{
		ProjectSettings: projectSettingsPG{conn}, Stacks: stackPG{conn}, Variables: variablePG{conn},
		Runs: runPG{conn}, RunJobs: runJobPG{conn}, RunLogs: runLogPG{conn}, StateVersions: stateVersionPG{conn},
		VcsConnections: vcsConnectionPG{conn}, Locks: conn,
	}
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to access IaC data").WithErrf("%s: %w", op, err)
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == uniqueViolation
}

// collect reads every row into T and maps it, or reports a database error named op.
func collect[T, M any](rows pgx.Rows, queryErr error, op string, toModel func(*T) M) ([]M, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	list, err := pgx.CollectRows(rows, pgx.RowToAddrOfStructByName[T])
	if err != nil {
		return nil, dbErr(op, err)
	}
	out := make([]M, len(list))
	for i, r := range list {
		out[i] = toModel(r)
	}
	return out, nil
}

// first is collect for at most one row; the zero M when there is none.
func first[T, M any](rows pgx.Rows, queryErr error, op string, toModel func(*T) M) (M, error) {
	list, err := collect(rows, queryErr, op, toModel)
	var zero M
	if err != nil || len(list) == 0 {
		return zero, err
	}
	return list[0], nil
}

func count(ctx context.Context, q interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}, op, sql string, args pgx.NamedArgs) (int, error) {
	var n int64
	if err := q.QueryRow(ctx, sql, args).Scan(&n); err != nil {
		return 0, dbErr(op, err)
	}
	return int(n), nil
}

func exec(ctx context.Context, conn pgtx.Conn, op, sql string, args pgx.NamedArgs) error {
	if _, err := conn.Writer().Exec(ctx, sql, args); err != nil {
		return dbErr(op, err)
	}
	return nil
}

type projectSettingsPG struct{ conn pgtx.Conn }

type projectSettingsRow struct {
	ID            string  `db:"id"`
	ProjectID     string  `db:"projectId"`
	OrgID         string  `db:"orgId"`
	GatewayID     *string `db:"gatewayId"`
	GatewayPoolID *string `db:"gatewayPoolId"`
}

const projectSettingsColumns = `id::text AS id, "projectId", "orgId"::text AS "orgId", "gatewayId"::text AS "gatewayId",
	"gatewayPoolId"::text AS "gatewayPoolId"`

func (r *projectSettingsRow) model() *models.ProjectSettings {
	return models.RestoreProjectSettings(models.ProjectSettingsRecord{
		ID: r.ID, ProjectID: r.ProjectID, OrgID: r.OrgID, GatewayID: r.GatewayID, GatewayPoolID: r.GatewayPoolID,
	})
}

func (s projectSettingsPG) FindByProjectID(ctx context.Context, projectID string) (*models.ProjectSettings, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+projectSettingsColumns+`
		FROM iac_project_settings WHERE "projectId" = @projectId LIMIT 1`, pgx.NamedArgs{"projectId": projectID})
	return first(rows, err, "iac.ProjectSettings.FindByProjectID", (*projectSettingsRow).model)
}

func (s projectSettingsPG) ListByExecutors(ctx context.Context, column ExecutorColumn, ids []string) ([]ExecutorAssignment, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	col := `"gatewayId"`
	if column == ExecutorGatewayPool {
		col = `"gatewayPoolId"`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT "projectId", "orgId"::text AS "orgId", `+col+`::text AS "executorId"
		FROM iac_project_settings WHERE `+col+` = ANY(@ids::uuid[])`, pgx.NamedArgs{"ids": ids})
	type row struct {
		ProjectID  string `db:"projectId"`
		OrgID      string `db:"orgId"`
		ExecutorID string `db:"executorId"`
	}
	return collect(rows, err, "iac.ProjectSettings.ListByExecutors", func(r *row) ExecutorAssignment {
		return ExecutorAssignment{ProjectID: r.ProjectID, OrgID: r.OrgID, ExecutorID: r.ExecutorID}
	})
}

func (s projectSettingsPG) Insert(ctx context.Context, settings *models.ProjectSettings) error {
	rec := settings.Record()
	return exec(ctx, s.conn, "iac.ProjectSettings.Insert", `INSERT INTO iac_project_settings
		(id, "projectId", "orgId", "gatewayId", "gatewayPoolId") VALUES (@id, @projectId, @orgId, @gatewayId, @gatewayPoolId)`,
		pgx.NamedArgs{"id": rec.ID, "projectId": rec.ProjectID, "orgId": rec.OrgID, "gatewayId": rec.GatewayID, "gatewayPoolId": rec.GatewayPoolID})
}

func (s projectSettingsPG) Save(ctx context.Context, settings *models.ProjectSettings) error {
	rec := settings.Record()
	return exec(ctx, s.conn, "iac.ProjectSettings.Save", `UPDATE iac_project_settings
		SET "gatewayId" = @gatewayId, "gatewayPoolId" = @gatewayPoolId, "updatedAt" = NOW() WHERE id = @id`,
		pgx.NamedArgs{"id": rec.ID, "gatewayId": rec.GatewayID, "gatewayPoolId": rec.GatewayPoolID})
}

type vcsConnectionPG struct{ conn pgtx.Conn }

type vcsConnectionRow struct {
	ID                      string `db:"id"`
	ProjectID               string `db:"projectId"`
	Provider                string `db:"provider"`
	AppConnectionID         string `db:"appConnectionId"`
	Repository              string `db:"repository"`
	Branch                  string `db:"branch"`
	SpeculativePlansEnabled bool   `db:"speculativePlansEnabled"`
	PostPlanComments        bool   `db:"postPlanComments"`
}

const vcsConnectionColumns = `id::text AS id, "projectId", provider, "appConnectionId"::text AS "appConnectionId",
	repository, branch, "speculativePlansEnabled", "postPlanComments"`

func (r *vcsConnectionRow) model() *models.VcsConnection {
	return models.RestoreVcsConnection(models.VcsConnectionRecord{
		ID: r.ID, ProjectID: r.ProjectID, Provider: models.VcsProvider(r.Provider),
		VcsSettings: models.VcsSettings{
			AppConnectionID: r.AppConnectionID, Repository: r.Repository, Branch: r.Branch,
			SpeculativePlansEnabled: r.SpeculativePlansEnabled, PostPlanComments: r.PostPlanComments,
		},
	})
}

func (s vcsConnectionPG) FindByProjectID(ctx context.Context, projectID string) (*models.VcsConnection, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+vcsConnectionColumns+`
		FROM iac_vcs_connections WHERE "projectId" = @projectId LIMIT 1`, pgx.NamedArgs{"projectId": projectID})
	return first(rows, err, "iac.VcsConnection.FindByProjectID", (*vcsConnectionRow).model)
}

func (s vcsConnectionPG) FindByRepository(ctx context.Context, repository string) ([]*models.VcsConnection, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+vcsConnectionColumns+`
		FROM iac_vcs_connections WHERE lower(repository) = lower(@repository) ORDER BY "createdAt" ASC LIMIT @limit`,
		pgx.NamedArgs{"repository": repository, "limit": MaxProjectsPerRepository})
	return collect(rows, err, "iac.VcsConnection.FindByRepository", (*vcsConnectionRow).model)
}

func (s vcsConnectionPG) CountByRepository(ctx context.Context, repository string) (int, error) {
	return count(ctx, s.conn.Reader(pgtx.Replica), "iac.VcsConnection.CountByRepository",
		`SELECT COUNT(id) FROM iac_vcs_connections WHERE lower(repository) = lower(@repository)`,
		pgx.NamedArgs{"repository": repository})
}

func vcsArgs(c *models.VcsConnection) pgx.NamedArgs {
	rec := c.Record()
	return pgx.NamedArgs{
		"id": rec.ID, "projectId": rec.ProjectID, "provider": string(rec.Provider), "appConnectionId": rec.AppConnectionID,
		"repository": rec.Repository, "branch": rec.Branch, "speculativePlansEnabled": rec.SpeculativePlansEnabled,
		"postPlanComments": rec.PostPlanComments,
	}
}

func (s vcsConnectionPG) Insert(ctx context.Context, c *models.VcsConnection) error {
	return exec(ctx, s.conn, "iac.VcsConnection.Insert", `INSERT INTO iac_vcs_connections
		(id, "projectId", provider, "appConnectionId", repository, branch, "speculativePlansEnabled", "postPlanComments")
		VALUES (@id, @projectId, @provider, @appConnectionId, @repository, @branch, @speculativePlansEnabled, @postPlanComments)`,
		vcsArgs(c))
}

func (s vcsConnectionPG) Save(ctx context.Context, c *models.VcsConnection) error {
	return exec(ctx, s.conn, "iac.VcsConnection.Save", `UPDATE iac_vcs_connections SET "appConnectionId" = @appConnectionId,
		repository = @repository, branch = @branch, "speculativePlansEnabled" = @speculativePlansEnabled,
		"postPlanComments" = @postPlanComments, "updatedAt" = NOW() WHERE id = @id`, vcsArgs(c))
}

func (s vcsConnectionPG) Delete(ctx context.Context, c *models.VcsConnection) error {
	return exec(ctx, s.conn, "iac.VcsConnection.Delete", `DELETE FROM iac_vcs_connections WHERE id = @id`,
		pgx.NamedArgs{"id": c.ID()})
}
