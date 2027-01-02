package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/kms/kmipserver/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const columns = `id, "orgId", name, "tokenVersion", "hostnamesOrIps", ttl, "keyAlgorithm", "createdAt", "updatedAt"`

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

type rowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func scanServer(row pgx.Row) (*models.Server, error) {
	var s models.Server
	err := row.Scan(&s.ID, &s.OrgID, &s.Name, &s.TokenVersion, &s.HostnamesOrIPs, &s.TTL, &s.KeyAlgorithm, &s.CreatedAt, &s.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row
	}
	if err != nil {
		return nil, err
	}
	return &s, nil
}

func (p *Postgres) one(ctx context.Context, q rowQuerier, what, sql string, args pgx.NamedArgs) (*models.Server, error) {
	server, err := scanServer(q.QueryRow(ctx, sql, args))
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to %s", what).WithErrf("kmipserver store: %s: %w", what, err)
	}
	return server, nil
}

func (p *Postgres) Create(ctx context.Context, server *models.Server) (*models.Server, error) {
	created, err := scanServer(p.conn.Writer().QueryRow(ctx,
		`INSERT INTO kmip_servers ("orgId", name, "hostnamesOrIps", ttl, "keyAlgorithm")
		 VALUES (@orgId, @name, @hostnamesOrIps, @ttl, @keyAlgorithm) RETURNING `+columns,
		pgx.NamedArgs{"orgId": server.OrgID, "name": server.Name, "hostnamesOrIps": server.HostnamesOrIPs, "ttl": server.TTL, "keyAlgorithm": server.KeyAlgorithm}))
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return nil, ErrNameTaken
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to create KMIP server").WithErrf("kmipserver store: create: %w", err)
	}
	return created, nil
}

func (p *Postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Server, error) {
	// Primary: a server logs in seconds after it is created or its token version changes.
	return p.one(ctx, p.conn.Reader(pgtx.Primary), "find KMIP server",
		`SELECT `+columns+` FROM kmip_servers WHERE id = @id`, pgx.NamedArgs{"id": id})
}

func (p *Postgres) FindInOrg(ctx context.Context, orgID, id uuid.UUID) (*models.Server, error) {
	// Primary: read right after create and update by the same request flow.
	return p.one(ctx, p.conn.Reader(pgtx.Primary), "find KMIP server",
		`SELECT `+columns+` FROM kmip_servers WHERE id = @id AND "orgId" = @orgId`, pgx.NamedArgs{"id": id, "orgId": orgID})
}

func (p *Postgres) ListByOrg(ctx context.Context, orgID uuid.UUID) ([]*models.Server, error) {
	rows, err := p.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM kmip_servers WHERE "orgId" = @orgId`, pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list KMIP servers").WithErrf("kmipserver store: list: %w", err)
	}
	defer rows.Close()
	servers := []*models.Server{}
	for rows.Next() {
		server, err := scanServer(rows)
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to list KMIP servers").WithErrf("kmipserver store: list scan: %w", err)
		}
		servers = append(servers, server)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to list KMIP servers").WithErrf("kmipserver store: list rows: %w", err)
	}
	return servers, nil
}

func (p *Postgres) Update(ctx context.Context, id uuid.UUID, changes models.Changes) (*models.Server, error) {
	return p.one(ctx, p.conn.Writer(), "update KMIP server",
		`UPDATE kmip_servers SET
		   "hostnamesOrIps" = COALESCE(@hostnamesOrIps, "hostnamesOrIps"),
		   "keyAlgorithm" = COALESCE(@keyAlgorithm, "keyAlgorithm"),
		   ttl = CASE WHEN @setTtl::boolean THEN @ttl ELSE ttl END,
		   "updatedAt" = NOW()
		 WHERE id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": id, "hostnamesOrIps": changes.HostnamesOrIPs, "keyAlgorithm": changes.KeyAlgorithm, "setTtl": changes.SetTTL, "ttl": changes.TTL})
}

func (p *Postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Server, error) {
	return p.one(ctx, p.conn.Writer(), "delete KMIP server",
		`DELETE FROM kmip_servers WHERE id = @id RETURNING `+columns, pgx.NamedArgs{"id": id})
}

func (p *Postgres) BumpTokenVersion(ctx context.Context, id uuid.UUID) (*models.Server, error) {
	return p.one(ctx, p.conn.Writer(), "update KMIP server",
		`UPDATE kmip_servers SET "tokenVersion" = "tokenVersion" + 1, "updatedAt" = NOW() WHERE id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": id})
}
