package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/reminder/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `r.id::text, r."secretId"::text, r.message, r."repeatDays", r."nextReminderDate", r."fromDate", r."createdAt", r."updatedAt"`
const joins = ` JOIN secrets_v2 s ON s.id = r."secretId"
 JOIN secret_folders f ON f.id = s."folderId"
 JOIN project_environments e ON e.id = f."envId"
 JOIN projects p ON p.id = e."projectId"`

func dbErr(err error) error {
	return errutil.DatabaseErr("Failed to query secret reminders").WithErrf("reminder: %w", err)
}

func scan(row pgx.Row, extra ...any) (models.Reminder, error) {
	var r models.Record
	fields := make([]any, 0, 8+len(extra))
	fields = append(fields, &r.ID, &r.SecretID, &r.Message, &r.RepeatDays, &r.NextReminderDate, &r.FromDate, &r.CreatedAt, &r.UpdatedAt)
	err := row.Scan(append(fields, extra...)...)
	if err != nil {
		return models.Reminder{}, err
	}
	return models.RestoreReminder(r), nil
}

func find(ctx context.Context, q pg.Querier, where, id string) (*models.Reminder, error) {
	r, err := scan(q.QueryRow(ctx, `SELECT `+columns+` FROM reminders r WHERE `+where, pgx.NamedArgs{"id": id}))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr(err)
	}
	return &r, nil
}

func (p *postgres) Find(ctx context.Context, secretID string) (*models.Reminder, error) {
	return find(ctx, p.conn.Reader(pgtx.Replica), `r."secretId" = @id`, secretID)
}

func (p *postgres) FindForUpdate(ctx context.Context, id string) (*models.Reminder, error) {
	return find(ctx, p.conn.Writer(), `r.id = @id FOR UPDATE`, id)
}

func (p *postgres) List(ctx context.Context, ids []string) ([]models.Reminder, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+` FROM reminders r WHERE r."secretId" = ANY(@ids::uuid[])`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, dbErr(err)
	}
	defer rows.Close()
	out := []models.Reminder{}
	for rows.Next() {
		r, err := scan(rows)
		if err != nil {
			return nil, dbErr(err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr(err)
	}
	return out, nil
}

func (p *postgres) ListDue(ctx context.Context, from, to time.Time) ([]Due, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+`, p."orgId"::text, p.id::text FROM reminders r`+joins+`
 WHERE r."nextReminderDate" BETWEEN @from AND @to AND e."deleteAfter" IS NULL AND p."deleteAfter" IS NULL
 ORDER BY r."nextReminderDate"`, pgx.NamedArgs{"from": from, "to": to})
	if err != nil {
		return nil, dbErr(err)
	}
	defer rows.Close()
	out := []Due{}
	for rows.Next() {
		var d Due
		d.Reminder, err = scan(rows, &d.OrgID, &d.ProjectID)
		if err != nil {
			return nil, dbErr(err)
		}
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr(err)
	}
	return out, nil
}

func (p *postgres) Save(ctx context.Context, secretID string, schedule models.Reminder, keepMessage, keepRepeat bool) (string, bool, error) {
	r := schedule.Record()
	args := pgx.NamedArgs{"secret": secretID, "message": r.Message, "repeat": r.RepeatDays, "next": r.NextReminderDate, "from": r.FromDate, "keepMessage": keepMessage, "keepRepeat": keepRepeat}
	q := p.conn.Writer()
	var id string
	err := q.QueryRow(ctx, `INSERT INTO reminders ("secretId",message,"repeatDays","nextReminderDate","fromDate")
 VALUES (@secret,@message,@repeat,@next,@from) ON CONFLICT ("secretId") DO NOTHING RETURNING id::text`, args).Scan(&id)
	if err == nil {
		return id, true, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", false, dbErr(err)
	}
	err = q.QueryRow(ctx, `UPDATE reminders SET message = CASE WHEN @keepMessage THEN message ELSE @message END,
 "repeatDays" = CASE WHEN @keepRepeat THEN "repeatDays" ELSE @repeat END, "nextReminderDate"=@next,
 "fromDate"=COALESCE(@from,"fromDate"), "updatedAt"=now() WHERE "secretId"=@secret RETURNING id::text`, args).Scan(&id)
	if err != nil {
		return "", false, dbErr(err)
	}
	return id, false, nil
}

func (p *postgres) Advance(ctx context.Context, id string, next time.Time) error {
	return p.exec(ctx, `UPDATE reminders SET "nextReminderDate"=@next,"updatedAt"=now() WHERE id=@id`, pgx.NamedArgs{"next": next, "id": id})
}
func (p *postgres) Delete(ctx context.Context, id string) error {
	return p.exec(ctx, `DELETE FROM reminders WHERE id=@id`, pgx.NamedArgs{"id": id})
}
func (p *postgres) DeleteBySecret(ctx context.Context, id string) error {
	return p.exec(ctx, `DELETE FROM reminders WHERE "secretId"=@id`, pgx.NamedArgs{"id": id})
}
func (p *postgres) exec(ctx context.Context, sql string, args pgx.NamedArgs) error {
	if _, err := p.conn.Writer().Exec(ctx, sql, args); err != nil {
		return dbErr(err)
	}
	return nil
}
