package store

import (
	"context"
	"fmt"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	table = "secret_read_activity"
	// Matches the migration that creates the first partitions.
	partitionFillFactor = 90
	// Creating or dropping a partition takes an exclusive lock on the whole table. Give up rather than
	// wait behind a slow read, which would stall every query queued after it; the next run tries again.
	partitionLockTimeoutMs = 10_000
	upsertChunkSize        = 1000
	lookupChunkSize        = 1000
)

var partitionName = regexp.MustCompile(`^` + table + `_(\d{8})_(\d{8})$`)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the secret_read_activity table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func (p *postgres) UpsertLastReads(ctx context.Context, reads []models.LastRead) error {
	latest := models.LatestPerKey(reads)
	for start := 0; start < len(latest); start += upsertChunkSize {
		chunk := latest[start:min(start+upsertChunkSize, len(latest))]
		var objectIDs, objectTypes, actorIDs, actorTypes []string
		var readAts, months []time.Time
		for _, r := range chunk {
			objectIDs = append(objectIDs, r.ObjectID)
			objectTypes = append(objectTypes, string(r.ObjectType))
			actorIDs = append(actorIDs, r.ActorID)
			actorTypes = append(actorTypes, string(r.ActorType))
			readAts = append(readAts, r.LastReadAt)
			months = append(months, models.MonthStart(r.LastReadAt, 0))
		}
		_, err := p.conn.Writer().Exec(ctx, `
			INSERT INTO secret_read_activity ("objectId", "objectType", "actorId", "actorType", "lastReadAt", "readMonth")
			SELECT * FROM unnest(@objectIds::uuid[], @objectTypes::text[], @actorIds::uuid[], @actorTypes::text[],
				@readAts::timestamptz[], @months::timestamptz[])
			ON CONFLICT ("objectId", "actorId", "objectType", "readMonth") DO UPDATE SET "lastReadAt" = excluded."lastReadAt"
			WHERE secret_read_activity."lastReadAt" < excluded."lastReadAt"`,
			pgx.NamedArgs{
				"objectIds": objectIDs, "objectTypes": objectTypes, "actorIds": actorIDs, "actorTypes": actorTypes,
				"readAts": readAts, "months": months,
			})
		if err != nil {
			return errutil.DatabaseErr("Upsert secret read activity").WithErrf("secretreadactivity.UpsertLastReads: %w", err)
		}
	}
	return nil
}

func (p *postgres) FindLastReads(ctx context.Context, objectIDs []string, since time.Time) ([]models.LastRead, error) {
	var reads []models.LastRead
	for start := 0; start < len(objectIDs); start += lookupChunkSize {
		chunk := objectIDs[start:min(start+lookupChunkSize, len(objectIDs))]
		rows, err := p.conn.Reader(pgtx.Replica).Query(ctx, `
			SELECT "objectId"::text, "objectType", "actorId"::text, "actorType", max("lastReadAt")
			FROM secret_read_activity
			WHERE "objectId" = ANY(@ids::uuid[]) AND "readMonth" >= @month AND "lastReadAt" >= @since
			GROUP BY "objectId", "objectType", "actorId", "actorType"`,
			pgx.NamedArgs{"ids": chunk, "month": models.MonthStart(since, 0), "since": since})
		if err != nil {
			return nil, errutil.DatabaseErr("Find secret read activity").WithErrf("secretreadactivity.FindLastReads: %w", err)
		}
		batch, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.LastRead, error) {
			var r models.LastRead
			var objectType, actorType string
			err := row.Scan(&r.ObjectID, &objectType, &r.ActorID, &actorType, &r.LastReadAt)
			r.ObjectType, r.ActorType = models.ObjectType(objectType), models.ReaderType(actorType)
			return r, err
		})
		if err != nil {
			return nil, errutil.DatabaseErr("Find secret read activity").WithErrf("secretreadactivity.FindLastReads: %w", err)
		}
		reads = append(reads, batch...)
	}
	return reads, nil
}

type partition struct {
	name   string
	endsAt time.Time
}

func (p *postgres) listPartitions(ctx context.Context) ([]partition, error) {
	rows, err := p.conn.Writer().Query(ctx,
		`SELECT c.relname::text FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'secret_read_activity'::regclass`)
	if err != nil {
		return nil, err
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	var partitions []partition
	for _, name := range names {
		match := partitionName.FindStringSubmatch(name)
		if match == nil {
			continue
		}
		endsAt, err := time.Parse("20060102", match[2])
		if err != nil {
			continue
		}
		partitions = append(partitions, partition{name: name, endsAt: endsAt})
	}
	return partitions, nil
}

// runPartitionDDL sends the lock timeout and the DDL as one simple-protocol query, which Postgres runs
// as a single implicit transaction, so SET LOCAL applies to the DDL alone.
func (p *postgres) runPartitionDDL(ctx context.Context, ddl string) error {
	_, err := p.conn.Writer().Exec(ctx, fmt.Sprintf("SET LOCAL lock_timeout = %d; %s", partitionLockTimeoutMs, ddl), pgx.QueryExecModeSimpleProtocol)
	return err
}

func (p *postgres) CreateMonthlyPartitions(ctx context.Context, firstMonth time.Time, count int) (int, error) {
	existing, err := p.listPartitions(ctx)
	if err != nil {
		return 0, errutil.DatabaseErr("Create secret read activity partitions").WithErrf("secretreadactivity.CreateMonthlyPartitions: %w", err)
	}
	have := map[string]bool{}
	for _, part := range existing {
		have[part.name] = true
	}
	created := 0
	for offset := range count {
		from, to := models.MonthStart(firstMonth, offset), models.MonthStart(firstMonth, offset+1)
		name := fmt.Sprintf("%s_%s_%s", table, from.Format("20060102"), to.Format("20060102"))
		if have[name] {
			continue
		}
		// The bounds are inlined because DDL takes no bind parameters. They come from date math, not input.
		ddl := fmt.Sprintf(`CREATE TABLE IF NOT EXISTS %s PARTITION OF %s FOR VALUES FROM ('%s') TO ('%s') WITH (fillfactor = %d)`,
			pgx.Identifier{name}.Sanitize(), table, from.Format(time.RFC3339), to.Format(time.RFC3339), partitionFillFactor)
		if err := p.runPartitionDDL(ctx, ddl); err != nil {
			return created, errutil.DatabaseErr("Create secret read activity partitions").WithErrf("secretreadactivity.CreateMonthlyPartitions(%s): %w", name, err)
		}
		created++
	}
	return created, nil
}

func (p *postgres) DropPartitionsEndingBefore(ctx context.Context, cutoff time.Time) (int, error) {
	existing, err := p.listPartitions(ctx)
	if err != nil {
		return 0, errutil.DatabaseErr("Drop secret read activity partitions").WithErrf("secretreadactivity.DropPartitionsEndingBefore: %w", err)
	}
	dropped := 0
	for _, part := range existing {
		if part.endsAt.After(cutoff) {
			continue
		}
		if err := p.runPartitionDDL(ctx, "DROP TABLE IF EXISTS "+pgx.Identifier{part.name}.Sanitize()); err != nil {
			return dropped, errutil.DatabaseErr("Drop secret read activity partitions").WithErrf("secretreadactivity.DropPartitionsEndingBefore(%s): %w", part.name, err)
		}
		dropped++
	}
	return dropped, nil
}
