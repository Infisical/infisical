package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	access "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/domain/platform/orginvite/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Store interface {
	FindUser(context.Context, string) (*models.User, error)
	FindUserByID(context.Context, uuid.UUID) (*models.User, error)
	EnsureUser(context.Context, string) (*models.User, error)
	FindMembership(context.Context, uuid.UUID, uuid.UUID) (*ac.Membership, error)
	FindMembershipByID(context.Context, uuid.UUID) (*ac.Membership, error)
	InsertMembership(context.Context, *ac.Membership) error
	FindCode(context.Context, uuid.UUID, uuid.UUID) (*models.Code, error)
	ReplaceCode(context.Context, uuid.UUID, uuid.UUID, string, time.Time) error
	DeleteCode(context.Context, uuid.UUID) (bool, error)
	MarkVerified(context.Context, uuid.UUID) error
	MarkInvited(context.Context, uuid.UUID) error
	LockOrganization(context.Context, uuid.UUID) error
}

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn} }

const userColumns = `id,username,COALESCE(email,''),COALESCE("firstName",''),COALESCE("isAccepted",false)`
const codeType = "organizationInvitation"

func scanUser(row pgx.Row) (*models.User, error) {
	var u models.User
	err := row.Scan(&u.ID, &u.Username, &u.Email, &u.FirstName, &u.Accepted)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Read invitation user").WithErr(err)
	}
	return &u, nil
}
func (s *postgres) FindUser(ctx context.Context, username string) (*models.User, error) {
	return scanUser(s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT `+userColumns+` FROM users WHERE username=@username`, pgx.NamedArgs{"username": username}))
}
func (s *postgres) FindUserByID(ctx context.Context, id uuid.UUID) (*models.User, error) {
	return scanUser(s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT `+userColumns+` FROM users WHERE id=@id`, pgx.NamedArgs{"id": id}))
}
func (s *postgres) EnsureUser(ctx context.Context, email string) (*models.User, error) {
	u, err := scanUser(s.conn.Writer().QueryRow(ctx, `INSERT INTO users(username,email,"authMethods") VALUES (@email,@email,ARRAY['email'])
 ON CONFLICT (username) DO NOTHING RETURNING `+userColumns, pgx.NamedArgs{"email": email}))
	if err != nil || u != nil {
		return u, err
	}
	return s.FindUser(ctx, email)
}
func (s *postgres) FindMembership(ctx context.Context, org, user uuid.UUID) (*ac.Membership, error) {
	rows, err := access.NewMembershipsPostgres(s.conn).FindByActors(ctx, ac.OrgScope(org), []ac.Actor{{ID: user, Kind: ac.ActorUser}}, pgtx.Primary)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return rows[0], nil
}
func (s *postgres) FindMembershipByID(ctx context.Context, id uuid.UUID) (*ac.Membership, error) {
	return access.NewMembershipsPostgres(s.conn).FindByID(ctx, id, pgtx.Primary)
}
func (s *postgres) InsertMembership(ctx context.Context, m *ac.Membership) error {
	return access.NewMembershipsPostgres(s.conn).Insert(ctx, m)
}
func (s *postgres) FindCode(ctx context.Context, org, user uuid.UUID) (*models.Code, error) {
	var c models.Code
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT id,"tokenHash","expiresAt" FROM auth_tokens
 WHERE type=@type AND "userId"=@user AND "orgId"=@org ORDER BY "createdAt" DESC LIMIT 1`, pgx.NamedArgs{"type": codeType, "org": org, "user": user}).Scan(&c.ID, &c.Hash, &c.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Read invitation code").WithErr(err)
	}
	return &c, nil
}
func (s *postgres) ReplaceCode(ctx context.Context, org, user uuid.UUID, hash string, expiry time.Time) error {
	db := s.conn.Writer()
	args := pgx.NamedArgs{"type": codeType, "org": org, "user": user, "hash": hash, "expiry": expiry}
	if _, err := db.Exec(ctx, `DELETE FROM auth_tokens WHERE type=@type AND "orgId"=@org AND "userId"=@user`, args); err != nil {
		return errutil.DatabaseErr("Replace invitation code").WithErr(err)
	}
	_, err := db.Exec(ctx, `INSERT INTO auth_tokens(type,"orgId","userId","tokenHash","expiresAt") VALUES (@type,@org,@user,@hash,@expiry)`, args)
	if err != nil {
		return errutil.DatabaseErr("Store invitation code").WithErr(err)
	}
	return nil
}
func (s *postgres) DeleteCode(ctx context.Context, id uuid.UUID) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `DELETE FROM auth_tokens WHERE id=@id AND type=@type`, pgx.NamedArgs{"id": id, "type": codeType})
	if err != nil {
		return false, errutil.DatabaseErr("Consume invitation code").WithErr(err)
	}
	return tag.RowsAffected() != 0, nil
}
func (s *postgres) MarkVerified(ctx context.Context, id uuid.UUID) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE users SET "isEmailVerified"=true WHERE id=@id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return errutil.DatabaseErr("Verify invitation email").WithErr(err)
	}
	return nil
}
func (s *postgres) MarkInvited(ctx context.Context, id uuid.UUID) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE memberships SET "lastInvitedAt"=now() WHERE id=@id AND status='invited'`, pgx.NamedArgs{"id": id})
	if err != nil {
		return errutil.DatabaseErr("Stamp organization invitation").WithErr(err)
	}
	return nil
}
func (s *postgres) LockOrganization(ctx context.Context, id uuid.UUID) error {
	var locked uuid.UUID
	err := s.conn.Writer().QueryRow(ctx, `SELECT id FROM organizations WHERE id=@id FOR UPDATE`, pgx.NamedArgs{"id": id}).Scan(&locked)
	if err != nil {
		return errutil.DatabaseErr("Lock invitation organization").WithErr(err)
	}
	return nil
}
