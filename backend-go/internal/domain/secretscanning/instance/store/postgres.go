package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretscanning/instance/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const projectType = "secret-scanning"

// Postgres writes the projects and memberships tables directly, as the TS project resolver does.
// TODO(port): projects — create through the projects service once it exposes project creation inside a caller's transaction.
type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

type projectRow struct {
	ID        string    `db:"id"`
	OrgID     string    `db:"orgId"`
	Name      string    `db:"name"`
	Slug      string    `db:"slug"`
	CreatedAt time.Time `db:"createdAt"`
}

func (r projectRow) model() models.Project {
	return models.Project{ID: r.ID, OrgID: r.OrgID, Name: r.Name, Slug: r.Slug, CreatedAt: r.CreatedAt}
}

const projectColumns = `id, "orgId"::text AS "orgId", name, slug, "createdAt"`

func (s *Postgres) ListProjects(ctx context.Context, orgID string) ([]models.Project, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+projectColumns+` FROM projects WHERE "orgId" = @orgId AND type = @type ORDER BY "createdAt" DESC`,
		pgx.NamedArgs{"orgId": orgID, "type": projectType})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Secret Scanning projects").WithErrf("instance.ListProjects(org=%s): %w", orgID, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[projectRow])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list Secret Scanning projects").WithErrf("instance.ListProjects(org=%s): %w", orgID, err)
	}
	projects := make([]models.Project, 0, len(found))
	for _, r := range found {
		projects = append(projects, r.model())
	}
	return projects, nil
}

func (s *Postgres) FindActiveProjectID(ctx context.Context, orgID string) (*string, error) {
	// Read from the primary: the resolver re-checks inside its transaction, and a replica lagging behind a
	// project just created would create a second one.
	var id string
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx,
		`SELECT id FROM projects WHERE "orgId" = @orgId AND type = @type ORDER BY "createdAt" DESC LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID, "type": projectType}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Secret Scanning project").WithErrf("instance.FindActiveProjectID(org=%s): %w", orgID, err)
	}
	return &id, nil
}

func (s *Postgres) FindProject(ctx context.Context, projectID string) (*models.Project, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+projectColumns+` FROM projects WHERE id = @id AND type = @type`,
		pgx.NamedArgs{"id": projectID, "type": projectType})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Secret Scanning project").WithErrf("instance.FindProject(id=%s): %w", projectID, err)
	}
	row, err := pgx.CollectOneRow(rows, pgx.RowToStructByName[projectRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Secret Scanning project").WithErrf("instance.FindProject(id=%s): %w", projectID, err)
	}
	project := row.model()
	return &project, nil
}

func (s *Postgres) LockProjectCreation(ctx context.Context, orgID string) error {
	if err := s.conn.LockID(ctx, keystore.PgLockCreateProject(orgID)); err != nil {
		return errutil.DatabaseErr("Failed to create Secret Scanning project").WithErrf("instance.LockProjectCreation(org=%s): %w", orgID, err)
	}
	return nil
}

func (s *Postgres) CreateProject(ctx context.Context, orgID, slug string) (*models.Project, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO projects (name, slug, type, "orgId", version, "pitVersionLimit")
		VALUES (@name, @slug, @type, @orgId, @version, @pitVersionLimit)
		RETURNING `+projectColumns,
		pgx.NamedArgs{
			"name": models.ProjectName, "slug": slug, "type": projectType, "orgId": orgID,
			"version": models.ProjectVersion, "pitVersionLimit": models.PITVersionLimit,
		})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to create Secret Scanning project").WithErrf("instance.CreateProject(org=%s): %w", orgID, err)
	}
	row, err := pgx.CollectOneRow(rows, pgx.RowToStructByName[projectRow])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to create Secret Scanning project").WithErrf("instance.CreateProject(org=%s): %w", orgID, err)
	}
	project := row.model()
	return &project, nil
}

func (s *Postgres) ListOrgAdmins(ctx context.Context, orgID string) ([]models.AdminActor, error) {
	// Inside the creating transaction, so the admins are read from the primary.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT DISTINCT m."actorUserId"::text, m."actorIdentityId"::text, m."actorGroupId"::text
		FROM memberships m JOIN membership_roles r ON r."membershipId" = m.id
		WHERE m.scope = 'organization' AND m."scopeOrgId" = @orgId AND m."isActive" = true
		  AND r.role = 'admin' AND r."isTemporary" = false`,
		pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list organization admins").WithErrf("instance.ListOrgAdmins(org=%s): %w", orgID, err)
	}
	defer rows.Close()
	var admins []models.AdminActor
	for rows.Next() {
		var user, identity, group *string
		if err := rows.Scan(&user, &identity, &group); err != nil {
			return nil, errutil.DatabaseErr("Failed to list organization admins").WithErrf("instance.ListOrgAdmins(org=%s): %w", orgID, err)
		}
		switch {
		case user != nil:
			admins = append(admins, models.AdminActor{Kind: models.ActorUser, ID: *user})
		case identity != nil:
			admins = append(admins, models.AdminActor{Kind: models.ActorIdentity, ID: *identity})
		case group != nil:
			admins = append(admins, models.AdminActor{Kind: models.ActorGroup, ID: *group})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to list organization admins").WithErrf("instance.ListOrgAdmins(org=%s): %w", orgID, err)
	}
	return admins, nil
}

func (s *Postgres) AddProjectAdmins(ctx context.Context, orgID, projectID string, admins []models.AdminActor) error {
	if len(admins) == 0 {
		return nil
	}
	var users, identities, groups []string
	for _, a := range admins {
		switch a.Kind {
		case models.ActorUser:
			users = append(users, a.ID)
		case models.ActorIdentity:
			identities = append(identities, a.ID)
		case models.ActorGroup:
			groups = append(groups, a.ID)
		}
	}
	_, err := s.conn.Writer().Exec(ctx, `
		WITH actors AS (
			SELECT u::uuid AS "actorUserId", NULL::uuid AS "actorIdentityId", NULL::uuid AS "actorGroupId" FROM unnest(@users::text[]) u
			UNION ALL SELECT NULL, i::uuid, NULL FROM unnest(@identities::text[]) i
			UNION ALL SELECT NULL, NULL, g::uuid FROM unnest(@groups::text[]) g
		), inserted AS (
			INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "actorUserId", "actorIdentityId", "actorGroupId", "isActive")
			SELECT 'project', @orgId, @projectId, "actorUserId", "actorIdentityId", "actorGroupId", true FROM actors
			RETURNING id
		)
		INSERT INTO membership_roles ("membershipId", role) SELECT id, 'admin' FROM inserted`,
		pgx.NamedArgs{"orgId": orgID, "projectId": projectID, "users": users, "identities": identities, "groups": groups})
	if err != nil {
		return errutil.DatabaseErr("Failed to add project admins").WithErrf("instance.AddProjectAdmins(project=%s): %w", projectID, err)
	}
	return nil
}
