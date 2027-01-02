package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/trustedip/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id,"projectId","ipAddress",type,prefix,"isActive",comment,"createdAt","updatedAt"`

func scan(row pgx.CollectableRow) (models.Entry, error) {
	var e models.Entry
	err := row.Scan(&e.ID, &e.ProjectID, &e.Address.IP, &e.Address.Family, &e.Address.Prefix,
		&e.Active, &e.Comment, &e.CreatedAt, &e.UpdatedAt)
	return e, err
}

func storeError(op string, err error) error {
	return errutil.DatabaseErr("Trusted IP database operation failed").WithName(op).WithErr(err)
}

func (s *postgres) List(ctx context.Context, project string) ([]models.Entry, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+` FROM trusted_ips WHERE "projectId"=@project`,
		pgx.NamedArgs{"project": project})
	if err != nil {
		return nil, storeError("Find one", err)
	}
	entries, err := pgx.CollectRows(rows, scan)
	if err != nil {
		return nil, storeError("Find one", err)
	}
	return entries, nil
}

func (s *postgres) Count(ctx context.Context, project string) (int, error) {
	var count int
	// The cap check must see committed entries even when the read replica lags.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(id) FROM trusted_ips WHERE "projectId"=@project`,
		pgx.NamedArgs{"project": project}).Scan(&count)
	if err != nil {
		return 0, storeError("CountTrustedIpsByProjectId", err)
	}
	return count, nil
}

func (s *postgres) write(ctx context.Context, op, sql string, args pgx.NamedArgs) (*models.Entry, error) {
	row := s.conn.Writer().QueryRow(ctx, sql, args)
	var entry models.Entry
	err := row.Scan(&entry.ID, &entry.ProjectID, &entry.Address.IP, &entry.Address.Family, &entry.Address.Prefix,
		&entry.Active, &entry.Comment, &entry.CreatedAt, &entry.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, storeError(op, err)
	}
	return &entry, nil
}

func (s *postgres) Create(ctx context.Context, project string, address models.Address, comment string, active bool) (*models.Entry, error) {
	return s.write(ctx, "Create", `INSERT INTO trusted_ips ("projectId","ipAddress",type,prefix,comment,"isActive")
		VALUES (@project,@ip,@type,@prefix,@comment,@active) RETURNING `+columns,
		pgx.NamedArgs{"project": project, "ip": address.IP, "type": address.Family, "prefix": address.Prefix, "comment": comment, "active": active})
}

func (s *postgres) Update(ctx context.Context, project, id string, address models.Address, comment string) (*models.Entry, error) {
	return s.write(ctx, "Update", `UPDATE trusted_ips SET "ipAddress"=@ip,type=@type,prefix=@prefix,comment=@comment
		WHERE "projectId"=@project AND id=@id::text::uuid RETURNING `+columns,
		pgx.NamedArgs{"project": project, "id": id, "ip": address.IP, "type": address.Family, "prefix": address.Prefix, "comment": comment})
}

func (s *postgres) Delete(ctx context.Context, project, id string) (*models.Entry, error) {
	return s.write(ctx, "Delete", `DELETE FROM trusted_ips WHERE "projectId"=@project AND id=@id::text::uuid RETURNING `+columns,
		pgx.NamedArgs{"project": project, "id": id})
}
