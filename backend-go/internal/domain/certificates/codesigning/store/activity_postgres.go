package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (s *postgres) ActivityTrend(ctx context.Context, projectID string, signerIDs []uuid.UUID, w models.ActivityWindow) (map[string]models.ActivityCount, error) {
	args := pgx.NamedArgs{"projectId": projectID, "start": w.Start, "end": w.End, "unit": w.TruncUnit(), "format": w.PeriodFormat()}
	signerFilter := ""
	if signerIDs != nil {
		signerFilter = `AND "signerId" = ANY(@signerIds)`
		args["signerIds"] = signerIDs
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT to_char(date_trunc(@unit, "createdAt"), @format) AS period,
			count(*) FILTER (WHERE status = 'success')::int AS success,
			count(*) FILTER (WHERE status IN ('failed', 'denied'))::int AS failed
		FROM pki_signing_operations
		WHERE "projectId" = @projectId AND "createdAt" >= @start AND "createdAt" <= @end `+signerFilter+`
		GROUP BY period`, args)
	if err != nil {
		return nil, dbErr("ActivityTrend", err)
	}
	defer rows.Close()
	counts := map[string]models.ActivityCount{}
	for rows.Next() {
		var period string
		var c models.ActivityCount
		if err := rows.Scan(&period, &c.Success, &c.Failed); err != nil {
			return nil, dbErr("ActivityTrend", err)
		}
		counts[period] = c
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("ActivityTrend", err)
	}
	return counts, nil
}

func (s *postgres) ActivityBySigner(ctx context.Context, projectID string, signerIDs []uuid.UUID, w models.ActivityWindow) ([]models.SignerPeriodActivity, error) {
	args := pgx.NamedArgs{"projectId": projectID, "start": w.Start, "end": w.End, "unit": w.TruncUnit(), "format": w.PeriodFormat()}
	signerFilter := ""
	if signerIDs != nil {
		signerFilter = `AND "signerId" = ANY(@signerIds)`
		args["signerIds"] = signerIDs
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT "signerId", to_char(date_trunc(@unit, "createdAt"), @format) AS period,
			count(*) FILTER (WHERE status = 'success')::int AS success,
			count(*) FILTER (WHERE status IN ('failed', 'denied'))::int AS failed
		FROM pki_signing_operations
		WHERE "projectId" = @projectId AND status IN ('success', 'failed', 'denied')
			AND "createdAt" >= @start AND "createdAt" <= @end `+signerFilter+`
		GROUP BY "signerId", period`, args)
	if err != nil {
		return nil, dbErr("ActivityBySigner", err)
	}
	defer rows.Close()
	var out []models.SignerPeriodActivity
	for rows.Next() {
		var row models.SignerPeriodActivity
		if err := rows.Scan(&row.SignerID, &row.Period, &row.Success, &row.Failed); err != nil {
			return nil, dbErr("ActivityBySigner", err)
		}
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("ActivityBySigner", err)
	}
	return out, nil
}

func (s *postgres) SignerNames(ctx context.Context, projectID string, signerIDs []uuid.UUID) ([]models.SignerName, error) {
	args := pgx.NamedArgs{"projectId": projectID}
	signerFilter := ""
	if signerIDs != nil {
		signerFilter = `AND id = ANY(@signerIds)`
		args["signerIds"] = signerIDs
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT id, name FROM pki_signers WHERE "projectId" = @projectId `+signerFilter, args)
	if err != nil {
		return nil, dbErr("SignerNames", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.SignerName, error) {
		var n models.SignerName
		err := row.Scan(&n.ID, &n.Name)
		return n, err
	})
	if err != nil {
		return nil, dbErr("SignerNames", err)
	}
	return out, nil
}
