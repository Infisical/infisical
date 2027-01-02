package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query certificate policies").WithErrf("certificatepolicy.%s: %w", op, err)
}

const policyColumns = `id, "projectId", name, description, subject, sans, "keyUsages", "extendedKeyUsages", algorithms,
	validity, "basicConstraints", "customExtensions", "allowWildcardCertificates", "createdAt", "updatedAt"`

type policyRow struct {
	ID                        uuid.UUID `db:"id"`
	ProjectID                 string    `db:"projectId"`
	Name                      string    `db:"name"`
	Description               *string   `db:"description"`
	Subject                   []byte    `db:"subject"`
	SANs                      []byte    `db:"sans"`
	KeyUsages                 []byte    `db:"keyUsages"`
	ExtendedKeyUsages         []byte    `db:"extendedKeyUsages"`
	Algorithms                []byte    `db:"algorithms"`
	Validity                  []byte    `db:"validity"`
	BasicConstraints          []byte    `db:"basicConstraints"`
	CustomExtensions          []byte    `db:"customExtensions"`
	AllowWildcardCertificates bool      `db:"allowWildcardCertificates"`
	CreatedAt                 time.Time `db:"createdAt"`
	UpdatedAt                 time.Time `db:"updatedAt"`
}

func (r policyRow) model() (*models.Policy, error) {
	rules, err := decodeRules(jsonColumns{
		Subject: r.Subject, SANs: r.SANs, KeyUsages: r.KeyUsages, ExtendedKeyUsages: r.ExtendedKeyUsages,
		Algorithms: r.Algorithms, Validity: r.Validity, BasicConstraints: r.BasicConstraints, CustomExtensions: r.CustomExtensions,
	}, r.AllowWildcardCertificates)
	if err != nil {
		return nil, err
	}
	return models.RestorePolicy(models.Record{
		ID: r.ID, ProjectID: r.ProjectID, Name: r.Name, Description: r.Description, Rules: rules,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}), nil
}

func writeArgs(p *models.Policy) (pgx.NamedArgs, error) {
	c, err := encodeRules(p.Rules())
	if err != nil {
		return nil, err
	}
	return pgx.NamedArgs{
		"id": p.ID(), "projectId": p.ProjectID(), "name": p.Name(), "description": p.Description(),
		"subject": c.Subject, "sans": c.SANs, "keyUsages": c.KeyUsages, "extendedKeyUsages": c.ExtendedKeyUsages,
		"algorithms": c.Algorithms, "validity": c.Validity, "basicConstraints": c.BasicConstraints,
		"customExtensions": c.CustomExtensions, "allowWildcardCertificates": p.Rules().AllowWildcardCertificates,
	}, nil
}

func (s *postgres) one(ctx context.Context, op string, q pg.Querier, sql string, args pgx.NamedArgs) (*models.Policy, error) {
	rows, err := q.Query(ctx, sql, args)
	if err != nil {
		return nil, dbErr(op, err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[policyRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	policy, err := row.model()
	if err != nil {
		return nil, dbErr(op, err)
	}
	return policy, nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Policy, error) {
	return s.one(ctx, "FindByID", s.conn.Reader(pgtx.Replica),
		`SELECT `+policyColumns+` FROM pki_certificate_policies WHERE id = @id`, pgx.NamedArgs{"id": id})
}

// FindByName reads the primary because it guards the slug of a policy about to be written.
func (s *postgres) FindByName(ctx context.Context, projectID, name string) (*models.Policy, error) {
	return s.one(ctx, "FindByName", s.conn.Reader(pgtx.Primary),
		`SELECT `+policyColumns+` FROM pki_certificate_policies WHERE "projectId" = @projectId AND name = @name LIMIT 1`,
		pgx.NamedArgs{"projectId": projectID, "name": name})
}

// escapeLike escapes the LIKE wildcards so a search matches them literally.
func escapeLike(value string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(value)
}

func (s *postgres) List(ctx context.Context, f ListFilter) ([]*models.Policy, error) {
	if f.IDs != nil && len(f.IDs) == 0 {
		return []*models.Policy{}, nil
	}
	sql := `SELECT ` + policyColumns + ` FROM pki_certificate_policies WHERE "projectId" = @projectId`
	args := pgx.NamedArgs{"projectId": f.ProjectID}
	if f.IDs != nil {
		sql += ` AND id::text = ANY(@ids)`
		args["ids"] = f.IDs
	}
	if f.Search != "" {
		sql += ` AND (name ILIKE @search OR description ILIKE @search)`
		args["search"] = "%" + escapeLike(f.Search) + "%"
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql+` ORDER BY "createdAt" DESC`, args)
	if err != nil {
		return nil, dbErr("List", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[policyRow])
	if err != nil {
		return nil, dbErr("List", err)
	}
	policies := make([]*models.Policy, len(found))
	for i, r := range found {
		if policies[i], err = r.model(); err != nil {
			return nil, dbErr("List", err)
		}
	}
	return policies, nil
}

func (s *postgres) Create(ctx context.Context, p *models.Policy) (*models.Policy, error) {
	args, err := writeArgs(p)
	if err != nil {
		return nil, dbErr("Create", err)
	}
	return s.one(ctx, "Create", s.conn.Writer(), `INSERT INTO pki_certificate_policies
		(id, "projectId", name, description, subject, sans, "keyUsages", "extendedKeyUsages", algorithms, validity,
		 "basicConstraints", "customExtensions", "allowWildcardCertificates")
		VALUES (@id, @projectId, @name, @description, @subject, @sans, @keyUsages, @extendedKeyUsages, @algorithms,
		 @validity, @basicConstraints, @customExtensions, @allowWildcardCertificates)
		RETURNING `+policyColumns, args)
}

func (s *postgres) Update(ctx context.Context, p *models.Policy) (*models.Policy, error) {
	args, err := writeArgs(p)
	if err != nil {
		return nil, dbErr("Update", err)
	}
	return s.one(ctx, "Update", s.conn.Writer(), `UPDATE pki_certificate_policies SET
		name = @name, description = @description, subject = @subject, sans = @sans, "keyUsages" = @keyUsages,
		"extendedKeyUsages" = @extendedKeyUsages, algorithms = @algorithms, validity = @validity,
		"basicConstraints" = @basicConstraints, "customExtensions" = @customExtensions,
		"allowWildcardCertificates" = @allowWildcardCertificates
		WHERE id = @id RETURNING `+policyColumns, args)
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM pki_certificate_policies WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("Delete", err)
	}
	return nil
}

// IsInUse reads the primary because it guards a delete.
func (s *postgres) IsInUse(ctx context.Context, id uuid.UUID) (bool, error) {
	var used bool
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT
		EXISTS (SELECT 1 FROM pki_certificate_profiles WHERE "certificatePolicyId" = @id)
		OR EXISTS (SELECT 1 FROM certificates WHERE "certificateTemplateId" = @id)`, pgx.NamedArgs{"id": id}).Scan(&used)
	if err != nil {
		return false, dbErr("IsInUse", err)
	}
	return used, nil
}

func (s *postgres) BoundProfiles(ctx context.Context, id uuid.UUID) ([]BoundProfile, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx,
		`SELECT id::text, slug, defaults FROM pki_certificate_profiles WHERE "certificatePolicyId" = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr("BoundProfiles", err)
	}
	defer rows.Close()
	var profiles []BoundProfile
	for rows.Next() {
		var p BoundProfile
		var raw []byte
		if err := rows.Scan(&p.ID, &p.Slug, &raw); err != nil {
			return nil, dbErr("BoundProfiles", err)
		}
		if raw != nil {
			var d profileDefaultsJSON
			if err := json.Unmarshal(raw, &d); err != nil {
				return nil, dbErr("BoundProfiles", err)
			}
			p.DeclaresCustomExtensions = len(d.CustomExtensions) > 0
			for _, san := range d.SubjectAltNames {
				p.DefaultSANs = append(p.DefaultSANs, models.DefaultSAN{Type: models.SANType(san.Type), Value: san.Value})
			}
		}
		profiles = append(profiles, p)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("BoundProfiles", err)
	}
	return profiles, nil
}

func (s *postgres) LockByID(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `SELECT id FROM pki_certificate_policies WHERE id = @id FOR UPDATE`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("LockByID", err)
	}
	return nil
}

func (s *postgres) HasMicrosoftAutoenrollmentProfiles(ctx context.Context, id uuid.UUID) (bool, error) {
	var found bool
	err := s.conn.Writer().QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM pki_certificate_profiles p
		JOIN pki_application_profiles ap ON ap."profileId" = p.id
		WHERE p."certificatePolicyId" = @id AND ap."microsoftAutoenrollmentConfigId" IS NOT NULL)`,
		pgx.NamedArgs{"id": id}).Scan(&found)
	if err != nil {
		return false, dbErr("HasMicrosoftAutoenrollmentProfiles", err)
	}
	return found, nil
}

// CountInOrgTree reads the primary because it guards the org's policy cap.
func (s *postgres) CountInOrgTree(ctx context.Context, orgID uuid.UUID) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `WITH root AS (
		SELECT COALESCE("rootOrgId", id) AS id FROM organizations WHERE id = @orgId
	)
	SELECT COUNT(id) FROM pki_certificate_policies WHERE "projectId" IN (
		SELECT id FROM projects WHERE type = 'cert-manager' AND "deleteAfter" IS NULL AND "orgId" IN (
			SELECT o.id FROM organizations o, root WHERE o.id = root.id OR o."rootOrgId" = root.id
		)
	)`, pgx.NamedArgs{"orgId": orgID}).Scan(&count)
	if err != nil {
		return 0, dbErr("CountInOrgTree", err)
	}
	return count, nil
}
