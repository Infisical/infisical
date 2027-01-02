package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/certmanagerinstance/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query Certificate Manager projects").WithErrf("%s: %w", op, err)
}

type projectRow struct {
	ID        string    `db:"id"`
	Name      string    `db:"name"`
	Slug      string    `db:"slug"`
	CreatedAt time.Time `db:"createdAt"`
}

func (s *postgres) ListProjects(ctx context.Context, orgID uuid.UUID) ([]models.Project, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT id, name, slug, "createdAt" FROM projects WHERE "orgId" = @orgId AND type = 'cert-manager'`,
		pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, dbErr("ListProjects", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[projectRow])
	if err != nil {
		return nil, dbErr("ListProjects", err)
	}
	projects := make([]models.Project, len(found))
	for i, r := range found {
		projects[i] = models.Project{ID: r.ID, Name: r.Name, Slug: r.Slug, CreatedAt: r.CreatedAt}
	}
	return projects, nil
}

func (s *postgres) IsCertManagerProject(ctx context.Context, projectID string, orgID uuid.UUID) (bool, error) {
	var found bool
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM projects WHERE id = @id AND "orgId" = @orgId AND type = 'cert-manager')`,
		pgx.NamedArgs{"id": projectID, "orgId": orgID}).Scan(&found)
	if err != nil {
		return false, dbErr("IsCertManagerProject", err)
	}
	return found, nil
}

func (s *postgres) FindOrg(ctx context.Context, orgID uuid.UUID) (*models.Org, error) {
	var org models.Org
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT "defaultCertManagerProjectId" FROM organizations WHERE id = @orgId`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&org.DefaultProjectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("FindOrg", err)
	}
	return &org, nil
}

func (s *postgres) SetDefaultProject(ctx context.Context, orgID uuid.UUID, projectID string) error {
	_, err := s.conn.Writer().Exec(ctx,
		`UPDATE organizations SET "defaultCertManagerProjectId" = @projectId WHERE id = @orgId`,
		pgx.NamedArgs{"orgId": orgID, "projectId": projectID})
	if err != nil {
		return dbErr("SetDefaultProject", err)
	}
	return nil
}

func (s *postgres) CountResources(ctx context.Context, projectIDs []string) (map[string]models.ResourceCounts, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT p.id,
			(SELECT count(*) FROM certificates c WHERE c."projectId" = p.id AND c."deletedAt" IS NULL),
			(SELECT count(*) FROM pki_syncs s WHERE s."projectId" = p.id),
			(SELECT count(*) FROM pki_alerts_v2 a WHERE a."projectId" = p.id)
		FROM projects p WHERE p.id = ANY(@ids)`, pgx.NamedArgs{"ids": projectIDs})
	if err != nil {
		return nil, dbErr("CountResources", err)
	}
	defer rows.Close()
	counts := map[string]models.ResourceCounts{}
	for rows.Next() {
		var id string
		var c models.ResourceCounts
		if err := rows.Scan(&id, &c.Certificates, &c.Syncs, &c.Alerts); err != nil {
			return nil, dbErr("CountResources", err)
		}
		if c != (models.ResourceCounts{}) {
			counts[id] = c
		}
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("CountResources", err)
	}
	return counts, nil
}
