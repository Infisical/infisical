package store

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/models"
	"github.com/infisical/api/internal/platform/crypto/hashing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, "orgId", "groupName", role, "roleId", "createdAt", "updatedAt"`

type row struct {
	ID        uuid.UUID  `db:"id"`
	OrgID     uuid.UUID  `db:"orgId"`
	GroupName string     `db:"groupName"`
	Role      string     `db:"role"`
	RoleID    *uuid.UUID `db:"roleId"`
	CreatedAt time.Time  `db:"createdAt"`
	UpdatedAt time.Time  `db:"updatedAt"`
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query external group organization role mappings").WithErrf("%s: %w", op, err)
}

func collect(rows pgx.Rows, queryErr error, op string) ([]models.Row, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, dbErr(op, err)
	}
	out := make([]models.Row, len(found))
	for i, r := range found {
		out[i] = models.Row(r)
	}
	return out, nil
}

func (s *postgres) FindByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Mappings, error) {
	rows, err := s.conn.Reader(from).Query(ctx,
		`SELECT `+columns+` FROM external_group_org_role_mappings WHERE "orgId" = @orgId`, pgx.NamedArgs{"orgId": orgID})
	found, err := collect(rows, err, "externalgrouprolemapping.FindByOrgID")
	if err != nil {
		return nil, err
	}
	return models.Restore(orgID, found), nil
}

// LockOrgMappings takes the key PgSqlLock.ExternalGroupOrgRoleMappingUpdate computes in the Node
// backend. It is frozen: pods of that backend take the same key during a rolling deploy.
func (s *postgres) LockOrgMappings(ctx context.Context, orgID uuid.UUID) error {
	key := hashing.PgAdvisoryLockHashText("external-group-org-role-mapping-update:" + orgID.String())
	if _, err := s.conn.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, key); err != nil {
		return dbErr("externalgrouprolemapping.LockOrgMappings", err)
	}
	return nil
}

func (s *postgres) Replace(ctx context.Context, current, next *models.Mappings) (*models.Mappings, error) {
	const op = "externalgrouprolemapping.Replace"
	orgID := current.OrgID()
	nextByName := map[string]models.Row{}
	for _, r := range next.Rows() {
		nextByName[r.GroupName] = r
	}
	currentNames := map[string]bool{}
	var toDelete []uuid.UUID
	var saved []models.Row
	for _, r := range current.Rows() {
		currentNames[r.GroupName] = true
		replacement, kept := nextByName[r.GroupName]
		if !kept {
			toDelete = append(toDelete, r.ID)
			continue
		}
		rows, err := s.conn.Writer().Query(ctx, `
			UPDATE external_group_org_role_mappings SET role = @role, "roleId" = @roleId
			WHERE id = @id AND "orgId" = @orgId RETURNING `+columns,
			pgx.NamedArgs{"id": r.ID, "orgId": orgID, "role": replacement.Role, "roleId": replacement.RoleID})
		updated, err := collect(rows, err, op)
		if err != nil {
			return nil, err
		}
		saved = append(saved, updated...)
	}
	if len(toDelete) > 0 {
		if _, err := s.conn.Writer().Exec(ctx,
			`DELETE FROM external_group_org_role_mappings WHERE "orgId" = @orgId AND id = ANY(@ids)`,
			pgx.NamedArgs{"orgId": orgID, "ids": toDelete}); err != nil {
			return nil, dbErr(op, err)
		}
	}
	for _, r := range next.Rows() {
		if currentNames[r.GroupName] {
			continue
		}
		rows, err := s.conn.Writer().Query(ctx, `
			INSERT INTO external_group_org_role_mappings (id, "orgId", "groupName", role, "roleId")
			VALUES (@id, @orgId, @groupName, @role, @roleId) RETURNING `+columns,
			pgx.NamedArgs{"id": r.ID, "orgId": orgID, "groupName": r.GroupName, "role": r.Role, "roleId": r.RoleID})
		inserted, err := collect(rows, err, op)
		if err != nil {
			return nil, err
		}
		saved = append(saved, inserted...)
	}
	return models.Restore(orgID, saved), nil
}

func (s *postgres) RenameGroup(ctx context.Context, orgID uuid.UUID, from, to string) error {
	_, err := s.conn.Writer().Exec(ctx,
		`UPDATE external_group_org_role_mappings SET "groupName" = @to WHERE "orgId" = @orgId AND "groupName" = @from`,
		pgx.NamedArgs{"orgId": orgID, "from": from, "to": to})
	if err != nil {
		return dbErr("externalgrouprolemapping.RenameGroup", err)
	}
	return nil
}
