package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/suborg/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbError(op string, err error) error {
	return errutil.DatabaseErr("Failed to %s", op).WithErrf("suborg: %w", err)
}

func (s *postgres) Create(ctx context.Context, org *models.Record) error {
	_, err := s.conn.Writer().Exec(ctx, `INSERT INTO organizations
		(id,name,slug,"rootOrgId","parentOrgId","orgWideSecretValueTrackingEnabled","shouldUseNewPrivilegeSystem","createdAt","updatedAt")
		VALUES (@id,@name,@slug,@root,@parent,true,true,@created,@updated)`,
		pgx.NamedArgs{"id": org.ID, "name": org.Name, "slug": org.Slug, "root": org.RootID, "parent": org.ParentID,
			"created": org.CreatedAt, "updated": org.UpdatedAt})
	if err != nil {
		return dbError("create sub-organization", err)
	}
	return nil
}

func (s *postgres) Delete(ctx context.Context, root, id uuid.UUID) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `DELETE FROM organizations WHERE id=@id AND "rootOrgId"=@root`,
		pgx.NamedArgs{"id": id, "root": root})
	if err != nil {
		return false, dbError("delete sub-organization", err)
	}
	return tag.RowsAffected() != 0, nil
}

func (s *postgres) HasMember(ctx context.Context, id uuid.UUID, actor accesscontrol.Actor) (bool, error) {
	var exists bool
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM memberships WHERE scope='organization'
		AND "scopeOrgId"=@id AND (("actorUserId"=@actor AND @kind='user') OR ("actorIdentityId"=@actor AND @kind='identity')))`,
		pgx.NamedArgs{"id": id, "actor": actor.ID, "kind": string(actor.Kind)}).Scan(&exists)
	if err != nil {
		return false, dbError("check sub-organization membership", err)
	}
	return exists, nil
}

// TODO(port): access-control. Delegate accepted membership writes to its Memberships service when ported.
func (s *postgres) AddMember(ctx context.Context, id uuid.UUID, actor accesscontrol.Actor, role string) error {
	_, err := s.conn.Writer().Exec(ctx, `WITH member AS (
		INSERT INTO memberships (scope,"scopeOrgId","actorUserId","actorIdentityId",status)
		VALUES ('organization',@id,CASE WHEN @kind='user' THEN @actor::uuid END,
		CASE WHEN @kind='identity' THEN @actor::uuid END,'accepted') RETURNING id
	) INSERT INTO membership_roles ("membershipId",role) SELECT id,@role FROM member`,
		pgx.NamedArgs{"id": id, "actor": actor.ID, "kind": string(actor.Kind), "role": role})
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return errutil.BadRequest("You are already a member of this sub-organization")
	}
	if err != nil {
		return dbError("add sub-organization member", err)
	}
	return nil
}
