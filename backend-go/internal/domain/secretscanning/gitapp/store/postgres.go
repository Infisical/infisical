package store

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretscanning/gitapp/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

var _ Store = (*Postgres)(nil)

const riskColumns = `id, description, "startLine", "endLine", "startColumn", "endColumn", file, "symlinkFile", commit, entropy,
	author, email, date, message, tags, "ruleID", fingerprint, "fingerPrintWithoutCommitId", "isFalsePositive", "isResolved",
	"riskOwner", "installationId", "repositoryId", "repositoryLink", "repositoryFullName", "pusherName", "pusherEmail", status,
	"orgId", "createdAt", "updatedAt"`

// riskOrderColumns quotes the columns a listing may sort by. The TS DAL sorts by "name" too, a column the table
// does not have, so that order fails in the database in both backends.
var riskOrderColumns = map[string]string{models.OrderByCreatedAt: `"createdAt"`, models.OrderByName: `"name"`}

func scanRisk(row pgx.Row) (*models.Risk, error) {
	var r models.Risk
	err := row.Scan(&r.ID, &r.Description, &r.StartLine, &r.EndLine, &r.StartColumn, &r.EndColumn, &r.File, &r.SymlinkFile,
		&r.Commit, &r.Entropy, &r.Author, &r.Email, &r.Date, &r.Message, &r.Tags, &r.RuleID, &r.Fingerprint,
		&r.FingerPrintWithoutCommitID, &r.IsFalsePositive, &r.IsResolved, &r.RiskOwner, &r.InstallationID, &r.RepositoryID,
		&r.RepositoryLink, &r.RepositoryFullName, &r.PusherName, &r.PusherEmail, &r.Status, &r.OrgID, &r.CreatedAt, &r.UpdatedAt)
	return &r, err
}

func collectRisks(rows pgx.Rows) ([]models.Risk, error) {
	defer rows.Close()
	risks := []models.Risk{}
	for rows.Next() {
		r, err := scanRisk(rows)
		if err != nil {
			return nil, err
		}
		risks = append(risks, *r)
	}
	return risks, rows.Err()
}

func (p *Postgres) ListRisks(ctx context.Context, orgID uuid.UUID, filter models.RiskFilter) ([]models.Risk, error) {
	orderColumn, ok := riskOrderColumns[filter.OrderBy]
	if !ok {
		orderColumn = riskOrderColumns[models.OrderByCreatedAt]
	}
	direction := "ASC"
	if filter.Descending {
		direction = "DESC"
	}
	where := []string{`"orgId" = @orgId`}
	args := pgx.NamedArgs{"orgId": orgID, "limit": filter.Limit, "offset": filter.Offset}
	if filter.RepositoryNames != nil {
		where = append(where, `"repositoryFullName" = ANY(@repositoryNames)`)
		args["repositoryNames"] = filter.RepositoryNames
	}
	if isResolved := filter.ResolvedStatus.IsResolvedFilter(); isResolved != nil {
		where = append(where, `"isResolved" = @isResolved`)
		args["isResolved"] = *isResolved
	}
	sql := fmt.Sprintf(`SELECT %s FROM secret_scanning_git_risks WHERE %s ORDER BY %s %s LIMIT @limit OFFSET @offset`,
		riskColumns, strings.Join(where, " AND "), orderColumn, direction)
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, sql, args)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list secret scanning risks").WithErrf("gitapp.ListRisks(org=%s): %w", orgID, err)
	}
	risks, err := collectRisks(rows)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list secret scanning risks").WithErrf("gitapp.ListRisks(org=%s): %w", orgID, err)
	}
	return risks, nil
}

func (p *Postgres) CountRisks(ctx context.Context, orgID uuid.UUID) (int, error) {
	var count int
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(*) FROM secret_scanning_git_risks WHERE "orgId" = @orgId`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count secret scanning risks").WithErrf("gitapp.CountRisks(org=%s): %w", orgID, err)
	}
	return count, nil
}

func (p *Postgres) ListRiskRepositories(ctx context.Context, orgID uuid.UUID) ([]string, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT DISTINCT "repositoryFullName" FROM secret_scanning_git_risks WHERE "orgId" = @orgId AND "repositoryFullName" IS NOT NULL`,
		pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list secret scanning repositories").WithErrf("gitapp.ListRiskRepositories(org=%s): %w", orgID, err)
	}
	repos, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list secret scanning repositories").WithErrf("gitapp.ListRiskRepositories(org=%s): %w", orgID, err)
	}
	return repos, nil
}

func (p *Postgres) ListAllRisks(ctx context.Context, orgID uuid.UUID) ([]models.Risk, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+riskColumns+` FROM secret_scanning_git_risks WHERE "orgId" = @orgId ORDER BY "createdAt" DESC`, pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list secret scanning risks").WithErrf("gitapp.ListAllRisks(org=%s): %w", orgID, err)
	}
	risks, err := collectRisks(rows)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list secret scanning risks").WithErrf("gitapp.ListAllRisks(org=%s): %w", orgID, err)
	}
	return risks, nil
}

func (p *Postgres) FindRisk(ctx context.Context, id uuid.UUID) (*models.Risk, error) {
	r, err := scanRisk(p.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT `+riskColumns+` FROM secret_scanning_git_risks WHERE id = @id`, pgx.NamedArgs{"id": id}))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret scanning risk").WithErrf("gitapp.FindRisk(id=%s): %w", id, err)
	}
	return r, nil
}

func (p *Postgres) UpdateRiskStatus(ctx context.Context, id uuid.UUID, status models.RiskStatus, isResolved bool) (*models.Risk, error) {
	r, err := scanRisk(p.conn.Writer().QueryRow(ctx,
		`UPDATE secret_scanning_git_risks SET status = @status, "isResolved" = @isResolved, "updatedAt" = now()
		WHERE id = @id RETURNING `+riskColumns,
		pgx.NamedArgs{"id": id, "status": string(status), "isResolved": isResolved}))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to update secret scanning risk").WithErrf("gitapp.UpdateRiskStatus(id=%s): %w", id, err)
	}
	return r, nil
}

func (p *Postgres) HasInstallation(ctx context.Context, orgID uuid.UUID) (bool, error) {
	var exists bool
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM git_app_org WHERE "orgId" = @orgId)`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&exists)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find secret scanning installation").WithErrf("gitapp.HasInstallation(org=%s): %w", orgID, err)
	}
	return exists, nil
}

func (p *Postgres) UpsertInstallSession(ctx context.Context, s models.InstallSession) error {
	_, err := p.conn.Writer().Exec(ctx, `INSERT INTO git_app_install_sessions ("sessionId", "orgId", "userId") VALUES (@sessionId, @orgId, @userId)
		ON CONFLICT ("orgId") DO UPDATE SET "sessionId" = excluded."sessionId", "userId" = excluded."userId", "updatedAt" = now()`,
		pgx.NamedArgs{"sessionId": s.SessionID, "orgId": s.OrgID, "userId": s.UserID})
	if err != nil {
		return errutil.DatabaseErr("Failed to create secret scanning installation session").WithErrf("gitapp.UpsertInstallSession(org=%s): %w", s.OrgID, err)
	}
	return nil
}

func (p *Postgres) FindInstallSession(ctx context.Context, sessionID string) (*models.InstallSession, error) {
	var s models.InstallSession
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT "sessionId", "orgId", "userId" FROM git_app_install_sessions WHERE "sessionId" = @sessionId`,
		pgx.NamedArgs{"sessionId": sessionID}).Scan(&s.SessionID, &s.OrgID, &s.UserID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret scanning installation session").WithErrf("gitapp.FindInstallSession: %w", err)
	}
	return &s, nil
}
