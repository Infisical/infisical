package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	insertChunkSize       = 1000
	readTimeout           = 120 * time.Second
	pruneStatementTimeout = 10 * time.Minute
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store {
	return &postgres{conn: conn}
}

func (s *postgres) Backend() models.Backend { return models.BackendPostgres }

func nullIfEmpty(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func (s *postgres) InsertBatch(ctx context.Context, logs []*models.Log) error {
	for start := 0; start < len(logs); start += insertChunkSize {
		chunk := logs[start:min(start+insertChunkSize, len(logs))]
		const columnCount = 14
		placeholders := make([]string, 0, len(chunk))
		args := make([]any, 0, len(chunk)*columnCount)
		for i, log := range chunk {
			actorMetadata, err := json.Marshal(log.ActorMetadata)
			if err != nil {
				return fmt.Errorf("encode actor metadata of audit log %s: %w", log.ID, err)
			}
			eventMetadata, err := json.Marshal(log.EventMetadata)
			if err != nil {
				return fmt.Errorf("encode event metadata of audit log %s: %w", log.ID, err)
			}
			params := make([]string, columnCount)
			for column := range params {
				params[column] = fmt.Sprintf("$%d", i*columnCount+column+1)
			}
			placeholders = append(placeholders, "("+strings.Join(params, ", ")+")")
			args = append(args,
				log.ID, log.Actor, string(actorMetadata), nullIfEmpty(log.IPAddress), log.EventType, string(eventMetadata),
				nullIfEmpty(log.UserAgent), nullIfEmpty(log.UserAgentType), log.ExpiresAt, log.CreatedAt, log.UpdatedAt,
				log.OrgID, nullIfEmpty(log.ProjectID), nullIfEmpty(log.ProjectName))
		}
		if _, err := s.conn.Writer().Exec(ctx, `
			INSERT INTO audit_logs (id, actor, "actorMetadata", "ipAddress", "eventType", "eventMetadata",
				"userAgent", "userAgentType", "expiresAt", "createdAt", "updatedAt", "orgId", "projectId", "projectName")
			VALUES `+strings.Join(placeholders, ", ")+` ON CONFLICT DO NOTHING`, args...); err != nil {
			return errutil.DatabaseErr("Failed to store audit logs").WithErrf("InsertBatch(count=%d): %w", len(chunk), err)
		}
	}
	return nil
}

const logColumns = `id::text, actor, "actorMetadata", "ipAddress", "eventType", "eventMetadata", "userAgent", "userAgentType",
	"expiresAt", "createdAt", "updatedAt", "orgId"::text, "projectId", "projectName"`

func scanLogs(rows pgx.Rows) ([]*models.Log, error) {
	defer rows.Close()
	logs := []*models.Log{}
	for rows.Next() {
		var log models.Log
		var ipAddress, userAgent, userAgentType, orgID, projectID, projectName *string
		var expiresAt *time.Time
		if err := rows.Scan(&log.ID, &log.Actor, &log.ActorMetadata, &ipAddress, &log.EventType, &log.EventMetadata,
			&userAgent, &userAgentType, &expiresAt, &log.CreatedAt, &log.UpdatedAt, &orgID, &projectID, &projectName); err != nil {
			return nil, err
		}
		for target, column := range map[*string]*string{
			&log.IPAddress: ipAddress, &log.UserAgent: userAgent, &log.UserAgentType: userAgentType,
			&log.OrgID: orgID, &log.ProjectID: projectID, &log.ProjectName: projectName,
		} {
			if column != nil {
				*target = *column
			}
		}
		if expiresAt != nil {
			log.ExpiresAt = *expiresAt
		}
		logs = append(logs, &log)
	}
	return logs, rows.Err()
}

// matching builds the WHERE clause of a filter. Containment (@>) is used on metadata so the GIN
// indexes serve it.
func matching(filter *models.Filter) (string, pgx.NamedArgs) {
	args := pgx.NamedArgs{"orgId": filter.OrgID, "startDate": filter.StartDate, "endDate": filter.EndDate}
	where := []string{`"orgId" = @orgId`, `"createdAt" >= @startDate`, `"createdAt" < @endDate`}
	if filter.ProjectID != "" {
		where = append(where, `"projectId" = @projectId`)
		args["projectId"] = filter.ProjectID
	}
	if filter.UserAgentType != "" {
		where = append(where, `"userAgentType" = @userAgentType`)
		args["userAgentType"] = filter.UserAgentType
	}
	if filter.ActorMetadataKey != "" {
		where = append(where, `"actorMetadata" @> jsonb_build_object(@actorKey::text, @actorValue::text)`)
		args["actorKey"], args["actorValue"] = filter.ActorMetadataKey, filter.ActorMetadataValue
	}
	if len(filter.EventMetadata) > 0 {
		// One containment check per key in TypeScript; a single object with every key is the same condition.
		encoded, _ := json.Marshal(filter.EventMetadata) //nolint:errcheck,errchkjson // a map of strings always encodes
		where = append(where, `"eventMetadata" @> @eventMetadata::jsonb`)
		args["eventMetadata"] = string(encoded)
	}
	if filter.Secret.Environment != "" || filter.Secret.SecretPath != "" {
		location := map[string]string{}
		if filter.Secret.Environment != "" {
			location["environment"] = filter.Secret.Environment
		}
		if filter.Secret.SecretPath != "" {
			location["secretPath"] = filter.Secret.SecretPath
		}
		encoded, _ := json.Marshal(location) //nolint:errcheck,errchkjson // a map of strings always encodes
		where = append(where, `"eventMetadata" @> @secretLocation::jsonb`)
		args["secretLocation"] = string(encoded)
	}
	if filter.Secret.SecretKey != "" {
		// A multi-secret event lists its keys under `secrets`.
		one, _ := json.Marshal(map[string]string{"secretKey": filter.Secret.SecretKey})      //nolint:errcheck,errchkjson // a map of strings always encodes
		many, _ := json.Marshal([]map[string]string{{"secretKey": filter.Secret.SecretKey}}) //nolint:errcheck,errchkjson // a map of strings always encodes
		where = append(where, `("eventMetadata" @> @secretKey::jsonb OR "eventMetadata"->'secrets' @> @secretKeys::jsonb)`)
		args["secretKey"], args["secretKeys"] = string(one), string(many)
	}
	if filter.ActorType != "" {
		where = append(where, `actor = @actorType`)
		args["actorType"] = filter.ActorType
	}
	if filter.EventTypes != nil {
		where = append(where, `"eventType" = ANY(@eventTypes)`)
		args["eventTypes"] = filter.EventTypes
	}
	if filter.ExcludedEventTypes != nil {
		where = append(where, `NOT ("eventType" = ANY(@excludedEventTypes))`)
		args["excludedEventTypes"] = filter.ExcludedEventTypes
	}
	return strings.Join(where, " AND "), args
}

func readError(err error, timeoutMessage, op string) error {
	var pgErr *pgconn.PgError
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &pgErr) && pgErr.Code == "57014") {
		return errutil.GatewayTimeout("%s", timeoutMessage).WithErrf("%s: %w", op, err)
	}
	return errutil.DatabaseErr("Failed to read audit logs").WithErrf("%s: %w", op, err)
}

func (s *postgres) Find(ctx context.Context, filter *models.Filter, page models.Page) ([]*models.Log, error) {
	const timeoutMessage = "Failed to fetch audit logs due to timeout. Add more search filters."
	ctx, cancel := context.WithTimeout(ctx, readTimeout)
	defer cancel()
	where, args := matching(filter)
	args["limit"], args["offset"] = page.Limit, page.Offset
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+logColumns+` FROM audit_logs WHERE `+where+` ORDER BY "createdAt" DESC LIMIT @limit OFFSET @offset`, args)
	if err != nil {
		return nil, readError(err, timeoutMessage, "Find")
	}
	logs, err := scanLogs(rows)
	if err != nil {
		return nil, readError(err, timeoutMessage, "Find scan")
	}
	return logs, nil
}

func (s *postgres) FindOlder(ctx context.Context, filter *models.Filter, after *models.Cursor, limit int) ([]*models.Log, error) {
	const timeoutMessage = "Failed to export audit logs due to timeout. Add more search filters."
	where, args := matching(filter)
	args["limit"] = limit
	if after != nil {
		where += ` AND "createdAt" <= @cursorAt AND ("createdAt" < @cursorAt OR id < @cursorId::uuid)`
		args["cursorAt"], args["cursorId"] = after.CreatedAt, after.ID
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+logColumns+` FROM audit_logs WHERE `+where+` ORDER BY "createdAt" DESC, id DESC LIMIT @limit`, args)
	if err != nil {
		return nil, readError(err, timeoutMessage, "FindOlder")
	}
	logs, err := scanLogs(rows)
	if err != nil {
		return nil, readError(err, timeoutMessage, "FindOlder scan")
	}
	return logs, nil
}

// No ORDER BY: the count only needs to know whether matches run past the limit, and sorting the
// window keeps reading after it is already full.
func (s *postgres) CountMatches(ctx context.Context, filter *models.Filter, limit int) (int, error) {
	const timeoutMessage = "Failed to count audit logs due to timeout. Add more search filters."
	ctx, cancel := context.WithTimeout(ctx, readTimeout)
	defer cancel()
	where, args := matching(filter)
	args["limit"] = limit
	var count int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT count(*) FROM (SELECT 1 FROM audit_logs WHERE `+where+` LIMIT @limit) matches`, args).Scan(&count)
	if err != nil {
		return 0, readError(err, timeoutMessage, "CountMatches")
	}
	return count, nil
}

// createdAt bounds the scan to the partitions that can hold expired logs.
func (s *postgres) DeleteExpired(ctx context.Context, before time.Time, limit int) (int, error) {
	if _, err := s.conn.Writer().Exec(ctx, fmt.Sprintf(`SET LOCAL statement_timeout = %d`, pruneStatementTimeout.Milliseconds())); err != nil {
		return 0, errutil.DatabaseErr("Failed to delete expired audit logs").WithErrf("DeleteExpired set timeout: %w", err)
	}
	tag, err := s.conn.Writer().Exec(ctx, `
		DELETE FROM audit_logs WHERE id IN (
			SELECT id FROM audit_logs WHERE "expiresAt" < @before AND "createdAt" < @before LIMIT @limit
		)`, pgx.NamedArgs{"before": before, "limit": limit})
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to delete expired audit logs").WithErrf("DeleteExpired: %w", err)
	}
	return int(tag.RowsAffected()), nil
}

// partitionsOf selects audit_logs and, when it is partitioned, its partitions.
const partitionsOf = `c.oid = 'audit_logs'::regclass OR c.oid IN (SELECT inhrelid FROM pg_inherits WHERE inhparent = 'audit_logs'::regclass)`

// Reads the primary: a replica has no statistics of its own for live tuples.
func (s *postgres) ApproximateRowCount(ctx context.Context) (int64, error) {
	var count int64
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT COALESCE(SUM(s.n_live_tup), 0)::bigint
		FROM pg_stat_user_tables s
		JOIN pg_class c ON s.relname = c.relname
		WHERE `+partitionsOf).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count audit logs").WithErrf("ApproximateRowCount: %w", err)
	}
	if count > 0 {
		return count, nil
	}
	// Before the first autovacuum the live tuple counter is empty; reltuples is the planner's estimate.
	err = s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT COALESCE(SUM(GREATEST(c.reltuples, 0)), 0)::bigint FROM pg_class c WHERE `+partitionsOf).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count audit logs").WithErrf("ApproximateRowCount reltuples: %w", err)
	}
	return count, nil
}
