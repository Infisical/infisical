package store

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/emaildomain/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(c pgtx.Conn) Store { return &postgres{conn: c} }

// The TypeScript advisory lock key must be identical during rolling upgrades.
// The TS pgAdvisoryLockHashText helper hashes this key in JavaScript, not with SQL hashtext().
const claimLockID = 1218391406

const cols = `id,"orgId",domain,"verificationMethod","verificationCode","verificationRecordName",status,"verifiedAt","codeExpiresAt","createdAt","updatedAt"`
const qualifiedCols = `d.id,d."orgId",d.domain,d."verificationMethod",d."verificationCode",d."verificationRecordName",d.status,d."verifiedAt",d."codeExpiresAt",d."createdAt",d."updatedAt"`
const rootOrg = `(SELECT COALESCE("rootOrgId",id) FROM organizations WHERE id=@org)`
const adminWhere = ` FROM email_domains d LEFT JOIN organizations o ON d."orgId"=o.id
	WHERE @search::text='' OR d.domain ILIKE @pattern OR o.name ILIKE @pattern`

func dbError(op string, err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "22001" {
		return errutil.DatabaseErr("One or more field values exceed the maximum length allowed for this resource").
			WithStatus(422).WithName("ValidationFailure").WithErr(err)
	}
	return errutil.DatabaseErr("Email domain database operation failed").WithName(op).WithErr(err)
}

func (s *postgres) LockClaim(ctx context.Context) error {
	if err := s.conn.LockID(ctx, claimLockID); err != nil {
		return dbError("LockEmailDomainClaim", err)
	}
	return nil
}

func scan(row pgx.Row, extra ...any) (*models.Domain, error) {
	var r models.Record
	dst := make([]any, 0, 11+len(extra))
	dst = append(dst, &r.ID, &r.OrgID, &r.Domain, &r.Method, &r.Code, &r.RecordName, &r.Status, &r.VerifiedAt, &r.ExpiresAt, &r.CreatedAt, &r.UpdatedAt)
	err := row.Scan(append(dst, extra...)...)
	if err != nil {
		return nil, err
	}
	r.ExpiresAt, r.CreatedAt, r.UpdatedAt = r.ExpiresAt.UTC(), r.CreatedAt.UTC(), r.UpdatedAt.UTC()
	if r.VerifiedAt != nil {
		*r.VerifiedAt = r.VerifiedAt.UTC()
	}
	return models.Restore(&r), nil
}

func one(row pgx.Row, op string) (*models.Domain, error) {
	d, err := scan(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbError(op, err)
	}
	return d, nil
}

func (s *postgres) list(ctx context.Context, from pgtx.ReadFrom, op, where string, args pgx.NamedArgs) ([]*models.Domain, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+cols+` FROM email_domains WHERE `+where, args)
	if err != nil {
		return nil, dbError(op, err)
	}
	domains, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*models.Domain, error) { return scan(row) })
	if err != nil {
		return nil, dbError(op, err)
	}
	return domains, nil
}

func (s *postgres) ListByOrg(ctx context.Context, org uuid.UUID, from pgtx.ReadFrom) ([]*models.Domain, error) {
	return s.list(ctx, from, "ListOrgEmailDomains", `"orgId"=@org`, pgx.NamedArgs{"org": org})
}
func (s *postgres) ListByRootOrgOf(ctx context.Context, org uuid.UUID, from pgtx.ReadFrom) ([]*models.Domain, error) {
	return s.list(ctx, from, "ListRootOrgEmailDomains", `"orgId"=`+rootOrg, pgx.NamedArgs{"org": org})
}
func (s *postgres) ListByName(ctx context.Context, name string, from pgtx.ReadFrom) ([]*models.Domain, error) {
	return s.list(ctx, from, "ListEmailDomainsByDomain", `domain=@domain`, pgx.NamedArgs{"domain": name})
}
func (s *postgres) Find(ctx context.Context, id uuid.UUID, org *uuid.UUID) (*models.Domain, error) {
	op := "FindEmailDomainById"
	if org != nil {
		op = "FindOrgEmailDomain"
	}
	return one(s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT `+cols+` FROM email_domains
		WHERE id=@id AND (@org::uuid IS NULL OR "orgId"=@org)`, pgx.NamedArgs{"id": id, "org": org}), op)
}

func (s *postgres) CountVerified(ctx context.Context, org uuid.UUID, from pgtx.ReadFrom) (int, error) {
	var n int
	err := s.conn.Reader(from).QueryRow(ctx, `SELECT count(*) FROM email_domains WHERE "orgId"=@org AND status='verified'`, pgx.NamedArgs{"org": org}).Scan(&n)
	if err != nil {
		return 0, dbError("CountVerifiedEmailDomains", err)
	}
	return n, nil
}
func (s *postgres) CountInOrgTree(ctx context.Context, org uuid.UUID) (int, error) {
	var n int
	// Read in the claim transaction so pending and verified claims share the cap.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(*) FROM email_domains WHERE "orgId" IN
		(SELECT id FROM organizations WHERE id=`+rootOrg+` OR "rootOrgId"=`+rootOrg+`)`, pgx.NamedArgs{"org": org}).Scan(&n)
	if err != nil {
		return 0, dbError("CountEmailDomainsInOrgTree", err)
	}
	return n, nil
}
func (s *postgres) OrgFlags(ctx context.Context, orgs []uuid.UUID, from pgtx.ReadFrom) ([]OrgFlags, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT id,coalesce("scimEnabled",false),coalesce("authEnforced",false)
		FROM organizations WHERE id=ANY(@ids)`, pgx.NamedArgs{"ids": orgs})
	if err != nil {
		return nil, dbError("ListOrgManagementFlags", err)
	}
	flags, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (OrgFlags, error) {
		var f OrgFlags
		err := row.Scan(&f.ID, &f.SCIM, &f.SSO)
		return f, err
	})
	if err != nil {
		return nil, dbError("ListOrgManagementFlags", err)
	}
	return flags, nil
}

func (s *postgres) ListAdmin(ctx context.Context, q Query) ([]AdminEntry, int, error) {
	pattern := "%" + strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_").Replace(q.Search) + "%"
	args := pgx.NamedArgs{"search": q.Search, "pattern": pattern, "limit": q.Limit, "offset": q.Offset}
	reader := s.conn.Reader(pgtx.Replica)
	rows, err := reader.Query(ctx, `SELECT `+qualifiedCols+`,o.name`+adminWhere+` ORDER BY d.domain LIMIT @limit OFFSET @offset`, args)
	if err != nil {
		return nil, 0, dbError("DatabaseError", err)
	}
	entries, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (AdminEntry, error) {
		var name *string
		d, err := scan(row, &name)
		return AdminEntry{Domain: d, OrgName: name}, err
	})
	if err != nil {
		return nil, 0, dbError("DatabaseError", err)
	}
	var total int
	if err := reader.QueryRow(ctx, `SELECT count(d.id)`+adminWhere, args).Scan(&total); err != nil {
		return nil, 0, dbError("DatabaseError", err)
	}
	return entries, total, nil
}

func (s *postgres) Insert(ctx context.Context, d *models.Domain) (*models.Domain, error) {
	r := d.Record()
	args := pgx.NamedArgs{"id": r.ID, "org": r.OrgID, "domain": r.Domain, "method": r.Method, "code": r.Code, "name": r.RecordName,
		"status": r.Status, "verified": r.VerifiedAt, "expires": r.ExpiresAt, "created": r.CreatedAt, "updated": r.UpdatedAt}
	return one(s.conn.Writer().QueryRow(ctx, `INSERT INTO email_domains (`+cols+`)
		VALUES (@id,@org,@domain,@method,@code,@name,@status,@verified,@expires,@created,@updated)
		RETURNING `+cols, args), "CreateEmailDomain")
}
func (s *postgres) Save(ctx context.Context, d *models.Domain) (*models.Domain, error) {
	r := d.Record()
	return one(s.conn.Writer().QueryRow(ctx, `UPDATE email_domains SET status=@status,"verifiedAt"=@verified WHERE id=@id RETURNING `+cols,
		pgx.NamedArgs{"id": r.ID, "status": r.Status, "verified": r.VerifiedAt}), "UpdateEmailDomain")
}
func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM email_domains WHERE id=@id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return dbError("DeleteEmailDomain", err)
	}
	return nil
}
