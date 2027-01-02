package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgresRelays struct{ conn pgtx.Conn }

// NewPostgresRelays returns the Relays store backed by the relays table.
func NewPostgresRelays(conn pgtx.Conn) Relays { return &postgresRelays{conn: conn} }

const relayColumns = `id::text AS id, "orgId"::text AS "orgId", "identityId"::text AS "identityId", name, host, heartbeat,
	"healthAlertedAt", "tokenVersion", "createdAt", "updatedAt"`

type relayRow struct {
	ID              string     `db:"id"`
	OrgID           *string    `db:"orgId"`
	IdentityID      *string    `db:"identityId"`
	Name            string     `db:"name"`
	Host            string     `db:"host"`
	Heartbeat       *time.Time `db:"heartbeat"`
	HealthAlertedAt *time.Time `db:"healthAlertedAt"`
	TokenVersion    int        `db:"tokenVersion"`
	CreatedAt       time.Time  `db:"createdAt"`
	UpdatedAt       time.Time  `db:"updatedAt"`
}

func (r *relayRow) model() *models.Relay {
	return models.RestoreRelay(models.RelayRecord{
		ID: r.ID, OrgID: r.OrgID, IdentityID: r.IdentityID, Name: r.Name, Host: r.Host, Heartbeat: r.Heartbeat,
		HealthAlertedAt: r.HealthAlertedAt, TokenVersion: r.TokenVersion, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func relayErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query relays").WithErrf("relay.%s: %w", op, err)
}

func oneRelay(rows pgx.Rows, queryErr error) (*models.Relay, error) {
	if queryErr != nil {
		return nil, queryErr
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[relayRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see package doc
	}
	if err != nil {
		return nil, err
	}
	return r.model(), nil
}

func manyRelays(rows pgx.Rows, queryErr error) ([]*models.Relay, error) {
	if queryErr != nil {
		return nil, queryErr
	}
	collected, err := pgx.CollectRows(rows, pgx.RowToStructByName[relayRow])
	if err != nil {
		return nil, err
	}
	relays := make([]*models.Relay, 0, len(collected))
	for i := range collected {
		relays = append(relays, collected[i].model())
	}
	return relays, nil
}

func (s *postgresRelays) find(ctx context.Context, from pgtx.ReadFrom, op, where string, args pgx.NamedArgs) (*models.Relay, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+relayColumns+` FROM relays WHERE `+where+` LIMIT 1`, args)
	relay, err := oneRelay(rows, err)
	if err != nil {
		return nil, relayErr(op, err)
	}
	return relay, nil
}

func (s *postgresRelays) FindByID(ctx context.Context, id string, from pgtx.ReadFrom) (*models.Relay, error) {
	if !isUUID(id) {
		return nil, nil //nolint:nilnil // see package doc
	}
	return s.find(ctx, from, "FindByID", `id = @id`, pgx.NamedArgs{"id": id})
}

func (s *postgresRelays) FindInOrg(ctx context.Context, id, orgID string) (*models.Relay, error) {
	if !isUUID(id) || !isUUID(orgID) {
		return nil, nil //nolint:nilnil // see package doc
	}
	return s.find(ctx, pgtx.Replica, "FindInOrg", `id = @id AND "orgId" = @orgId`, pgx.NamedArgs{"id": id, "orgId": orgID})
}

// orgScope matches an org's relays, or the instance relays when orgID is nil.
const orgScope = `(("orgId" IS NULL AND @orgId::uuid IS NULL) OR "orgId" = @orgId::uuid)`

func (s *postgresRelays) FindByName(ctx context.Context, name string, orgID *string) (*models.Relay, error) {
	if orgID != nil && !isUUID(*orgID) {
		return nil, nil //nolint:nilnil // see package doc
	}
	return s.find(ctx, pgtx.Replica, "FindByName", `name = @name AND `+orgScope, pgx.NamedArgs{"name": name, "orgId": orgID})
}

func (s *postgresRelays) FindByIdentity(ctx context.Context, identityID, orgID string) (*models.Relay, error) {
	if !isUUID(identityID) || !isUUID(orgID) {
		return nil, nil //nolint:nilnil // see package doc
	}
	return s.find(ctx, pgtx.Replica, "FindByIdentity", `"identityId" = @identityId AND "orgId" = @orgId`,
		pgx.NamedArgs{"identityId": identityID, "orgId": orgID})
}

func (s *postgresRelays) List(ctx context.Context, orgID *string) ([]*models.Relay, error) {
	if orgID != nil && !isUUID(*orgID) {
		return []*models.Relay{}, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+relayColumns+` FROM relays WHERE `+orgScope, pgx.NamedArgs{"orgId": orgID})
	relays, err := manyRelays(rows, err)
	if err != nil {
		return nil, relayErr("List", err)
	}
	return relays, nil
}

func (s *postgresRelays) ListHeartbeatStale(ctx context.Context) ([]*models.Relay, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+relayColumns+` FROM relays
		WHERE heartbeat IS NOT NULL AND heartbeat < @staleBefore AND ("healthAlertedAt" IS NULL OR "healthAlertedAt" < heartbeat)`,
		pgx.NamedArgs{"staleBefore": time.Now().Add(-models.RelayHeartbeatStaleAfter)})
	relays, err := manyRelays(rows, err)
	if err != nil {
		return nil, relayErr("ListHeartbeatStale", err)
	}
	return relays, nil
}

func (s *postgresRelays) Insert(ctx context.Context, relay *models.Relay) (*models.Relay, error) {
	rec := relay.Record()
	rows, err := s.conn.Writer().Query(ctx, `INSERT INTO relays (id, "orgId", "identityId", name, host, "createdAt", "updatedAt")
		VALUES (@id, @orgId, @identityId, @name, @host, @createdAt, @updatedAt) RETURNING `+relayColumns, pgx.NamedArgs{
		"id": rec.ID, "orgId": rec.OrgID, "identityId": rec.IdentityID, "name": rec.Name, "host": rec.Host,
		"createdAt": rec.CreatedAt, "updatedAt": rec.UpdatedAt,
	})
	inserted, err := oneRelay(rows, err)
	if isPgCode(err, pgUniqueViolation) {
		return nil, errutil.BadRequest("A relay named \"%s\" already exists", rec.Name)
	}
	if err != nil {
		return nil, relayErr("Insert", err)
	}
	return inserted, nil
}

func (s *postgresRelays) CountInOrgTree(ctx context.Context, orgID string) (int, error) {
	if !isUUID(orgID) {
		return 0, nil
	}
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(id)::int FROM relays WHERE "orgId" IN (`+orgTreeSQL+`)`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&count)
	if err != nil {
		return 0, relayErr("CountInOrgTree", err)
	}
	return count, nil
}

func (s *postgresRelays) UpdateHost(ctx context.Context, id, host string) (*models.Relay, error) {
	if !isUUID(id) {
		return nil, nil //nolint:nilnil // see package doc
	}
	rows, err := s.conn.Writer().Query(ctx, `UPDATE relays SET host = @host WHERE id = @id RETURNING `+relayColumns,
		pgx.NamedArgs{"id": id, "host": host})
	updated, err := oneRelay(rows, err)
	if err != nil {
		return nil, relayErr("UpdateHost", err)
	}
	return updated, nil
}

func (s *postgresRelays) RecordHeartbeat(ctx context.Context, id string, at time.Time) error {
	if !isUUID(id) {
		return nil
	}
	if _, err := s.conn.Writer().Exec(ctx, `UPDATE relays SET heartbeat = @at WHERE id = @id`, pgx.NamedArgs{"id": id, "at": at}); err != nil {
		return relayErr("RecordHeartbeat", err)
	}
	return nil
}

func (s *postgresRelays) MarkHealthAlerted(ctx context.Context, ids []string, at time.Time) error {
	valid := make([]string, 0, len(ids))
	for _, id := range ids {
		if isUUID(id) {
			valid = append(valid, id)
		}
	}
	if len(valid) == 0 {
		return nil
	}
	if _, err := s.conn.Writer().Exec(ctx, `UPDATE relays SET "healthAlertedAt" = @at WHERE id = ANY(@ids::uuid[])`,
		pgx.NamedArgs{"ids": valid, "at": at}); err != nil {
		return relayErr("MarkHealthAlerted", err)
	}
	return nil
}

func (s *postgresRelays) BumpTokenVersion(ctx context.Context, id string) (*int, error) {
	if !isUUID(id) {
		return nil, nil //nolint:nilnil // see package doc
	}
	var version int
	err := s.conn.Writer().QueryRow(ctx, `UPDATE relays SET "tokenVersion" = "tokenVersion" + 1, heartbeat = NULL
		WHERE id = @id RETURNING "tokenVersion"`, pgx.NamedArgs{"id": id}).Scan(&version)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // see package doc
	}
	if err != nil {
		return nil, relayErr("BumpTokenVersion", err)
	}
	return &version, nil
}

func (s *postgresRelays) Delete(ctx context.Context, id string) (*models.Relay, error) {
	if !isUUID(id) {
		return nil, nil //nolint:nilnil // see package doc
	}
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM relays WHERE id = @id RETURNING `+relayColumns, pgx.NamedArgs{"id": id})
	deleted, err := oneRelay(rows, err)
	if err != nil {
		return nil, relayErr("Delete", err)
	}
	return deleted, nil
}
