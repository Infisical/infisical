package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by Postgres.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

// Every read joins the folder's environment: it places the service in a project, and a service in
// an environment scheduled for deletion is hidden.
const selectServices = `
	SELECT s.id::text AS id, s.name, s."hostPattern", s."isEnabled", s."folderId"::text AS "folderId",
	       s."createdAt", s."updatedAt", s."lastUsedAt", e."projectId", e.slug AS "envSlug"
	FROM proxied_services s
	JOIN secret_folders f ON f.id = s."folderId"
	JOIN project_environments e ON e.id = f."envId"
	WHERE e."deleteAfter" IS NULL`

type serviceRow struct {
	ID          string     `db:"id"`
	Name        string     `db:"name"`
	HostPattern string     `db:"hostPattern"`
	IsEnabled   bool       `db:"isEnabled"`
	FolderID    string     `db:"folderId"`
	CreatedAt   time.Time  `db:"createdAt"`
	UpdatedAt   time.Time  `db:"updatedAt"`
	LastUsedAt  *time.Time `db:"lastUsedAt"`
	ProjectID   string     `db:"projectId"`
	EnvSlug     string     `db:"envSlug"`
}

func (r *serviceRow) model() *models.Service {
	return models.RestoreService(models.ServiceRecord{
		ID: r.ID, Name: r.Name, HostPattern: r.HostPattern, IsEnabled: r.IsEnabled, FolderID: r.FolderID,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, LastUsedAt: r.LastUsedAt,
		ProjectID: r.ProjectID, EnvironmentSlug: r.EnvSlug,
	})
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query proxied services").WithErrf("%s: %w", op, err)
}

func (s *postgres) findOne(ctx context.Context, q pg.Querier, op, where string, args pgx.NamedArgs) (*models.Service, error) {
	rows, err := q.Query(ctx, selectServices+where, args)
	if err != nil {
		return nil, dbErr(op, err)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[serviceRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return r.model(), nil
}

func (s *postgres) FindByID(ctx context.Context, id string) (*models.Service, error) {
	return s.findOne(ctx, s.conn.Reader(pgtx.Replica), "FindByID", ` AND s.id = @id`, pgx.NamedArgs{"id": id})
}

func (s *postgres) FindByName(ctx context.Context, folderID, name string) (*models.Service, error) {
	return s.findOne(ctx, s.conn.Reader(pgtx.Replica), "FindByName",
		` AND s."folderId" = @folderId AND s.name = @name`, pgx.NamedArgs{"folderId": folderID, "name": name})
}

func (s *postgres) ListByFolder(ctx context.Context, folderID string) ([]*models.Service, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, selectServices+` AND s."folderId" = @folderId`,
		pgx.NamedArgs{"folderId": folderID})
	if err != nil {
		return nil, dbErr("ListByFolder", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[serviceRow])
	if err != nil {
		return nil, dbErr("ListByFolder", err)
	}
	services := make([]*models.Service, len(found))
	for i := range found {
		services[i] = found[i].model()
	}
	return services, nil
}

const credentialColumns = `id::text AS id, "serviceId"::text AS "serviceId", "secretKey", role, "headerName", "headerPrefix",
	"headerPurpose", "placeholderKey", "placeholderValue", "substitutionSurfaces", "dynamicSecretName", "dynamicSecretField"`

type credentialRow struct {
	ID                   string   `db:"id"`
	ServiceID            string   `db:"serviceId"`
	SecretKey            *string  `db:"secretKey"`
	Role                 string   `db:"role"`
	HeaderName           *string  `db:"headerName"`
	HeaderPrefix         *string  `db:"headerPrefix"`
	HeaderPurpose        *string  `db:"headerPurpose"`
	PlaceholderKey       *string  `db:"placeholderKey"`
	PlaceholderValue     *string  `db:"placeholderValue"`
	SubstitutionSurfaces []string `db:"substitutionSurfaces"`
	DynamicSecretName    *string  `db:"dynamicSecretName"`
	DynamicSecretField   *string  `db:"dynamicSecretField"`
}

func text(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func (r *credentialRow) model() models.Credential {
	c := models.Credential{
		ID: r.ID, ServiceID: r.ServiceID, SecretKey: text(r.SecretKey), Role: models.CredentialRole(r.Role),
		HeaderName: text(r.HeaderName), HeaderPrefix: r.HeaderPrefix, HeaderPurpose: models.HeaderPurpose(text(r.HeaderPurpose)),
		PlaceholderKey: text(r.PlaceholderKey), PlaceholderValue: text(r.PlaceholderValue),
		DynamicSecretName: text(r.DynamicSecretName), DynamicSecretField: text(r.DynamicSecretField),
	}
	if r.SubstitutionSurfaces != nil {
		c.SubstitutionSurfaces = make([]models.SubstitutionSurface, len(r.SubstitutionSurfaces))
		for i, surface := range r.SubstitutionSurfaces {
			c.SubstitutionSurfaces[i] = models.SubstitutionSurface(surface)
		}
	}
	return c
}

func collectCredentials(rows pgx.Rows, queryErr error, op string) ([]models.Credential, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[credentialRow])
	if err != nil {
		return nil, dbErr(op, err)
	}
	credentials := make([]models.Credential, len(found))
	for i := range found {
		credentials[i] = found[i].model()
	}
	return credentials, nil
}

func (s *postgres) ListCredentials(ctx context.Context, serviceIDs []string) ([]models.Credential, error) {
	if len(serviceIDs) == 0 {
		return []models.Credential{}, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+credentialColumns+` FROM proxied_service_credentials WHERE "serviceId" = ANY(@ids::uuid[])`,
		pgx.NamedArgs{"ids": serviceIDs})
	return collectCredentials(rows, err, "ListCredentials")
}

func (s *postgres) Save(ctx context.Context, service *models.Service) (*models.Service, error) {
	rec := service.Record()
	tag, err := s.conn.Writer().Exec(ctx,
		`UPDATE proxied_services SET name = @name, "hostPattern" = @hostPattern, "isEnabled" = @isEnabled WHERE id = @id`,
		pgx.NamedArgs{"id": rec.ID, "name": rec.Name, "hostPattern": rec.HostPattern, "isEnabled": rec.IsEnabled})
	if err != nil {
		return nil, dbErr("Save", err)
	}
	if tag.RowsAffected() == 0 {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	// Read back on the connection that wrote, which a replica may not have caught up with.
	return s.findOne(ctx, s.conn.Writer(), "Save", ` AND s.id = @id`, pgx.NamedArgs{"id": rec.ID})
}

func (s *postgres) ReplaceCredentials(ctx context.Context, serviceID string, credentials []models.Credential) ([]models.Credential, error) {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM proxied_service_credentials WHERE "serviceId" = @id`,
		pgx.NamedArgs{"id": serviceID}); err != nil {
		return nil, dbErr("ReplaceCredentials", err)
	}
	stored := make([]models.Credential, 0, len(credentials))
	for _, c := range credentials {
		var surfaces []string
		if c.SubstitutionSurfaces != nil {
			surfaces = make([]string, len(c.SubstitutionSurfaces))
			for i, surface := range c.SubstitutionSurfaces {
				surfaces[i] = string(surface)
			}
		}
		rows, err := s.conn.Writer().Query(ctx, `
			INSERT INTO proxied_service_credentials ("serviceId", "secretKey", role, "headerName", "headerPrefix", "headerPurpose",
				"placeholderKey", "placeholderValue", "substitutionSurfaces", "dynamicSecretName", "dynamicSecretField")
			VALUES (@serviceId, @secretKey, @role, @headerName, @headerPrefix, @headerPurpose,
				@placeholderKey, @placeholderValue, @substitutionSurfaces, @dynamicSecretName, @dynamicSecretField)
			RETURNING `+credentialColumns,
			pgx.NamedArgs{
				"serviceId": serviceID, "secretKey": nullable(c.SecretKey), "role": string(c.Role),
				"headerName": nullable(c.HeaderName), "headerPrefix": c.HeaderPrefix,
				"headerPurpose": nullable(string(c.HeaderPurpose)), "placeholderKey": nullable(c.PlaceholderKey),
				"placeholderValue": nullable(c.PlaceholderValue), "substitutionSurfaces": surfaces,
				"dynamicSecretName": nullable(c.DynamicSecretName), "dynamicSecretField": nullable(c.DynamicSecretField),
			})
		inserted, err := collectCredentials(rows, err, "ReplaceCredentials")
		if err != nil {
			return nil, err
		}
		stored = append(stored, inserted...)
	}
	return stored, nil
}

func (s *postgres) Delete(ctx context.Context, id string) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM proxied_services WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("Delete", err)
	}
	return nil
}

func (s *postgres) StampLastUsed(ctx context.Context, id string) error {
	if _, err := s.conn.Writer().Exec(ctx, `UPDATE proxied_services SET "lastUsedAt" = NOW() WHERE id = @id`,
		pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("StampLastUsed", err)
	}
	return nil
}

type dashboardRow struct {
	serviceRow
	EnvID   string `db:"envId"`
	EnvName string `db:"envName"`
}

func (s *postgres) ListForDashboard(ctx context.Context, filter DashboardFilter) ([]DashboardEntry, error) {
	// The direction comes from a fixed set, so it is safe to splice into the SQL.
	direction := "ASC"
	if filter.Descending {
		direction = "DESC"
	}
	args := pgx.NamedArgs{"folderIds": filter.FolderIDs}
	query := `
		WITH w AS (
			SELECT s.id::text AS id, s.name, s."hostPattern", s."isEnabled", s."folderId"::text AS "folderId",
			       s."createdAt", s."updatedAt", s."lastUsedAt", e."projectId", e.slug AS "envSlug",
			       e.id::text AS "envId", e.name AS "envName",
			       DENSE_RANK() OVER (ORDER BY s.name ` + direction + `) AS rank
			FROM proxied_services s
			JOIN secret_folders f ON f.id = s."folderId"
			JOIN project_environments e ON e.id = f."envId"
			WHERE e."deleteAfter" IS NULL AND s."folderId" = ANY(@folderIds::uuid[])`
	if filter.Search != "" {
		query += ` AND s.name ILIKE @search`
		args["search"] = "%" + sqlfilter.EscapeLike(filter.Search) + "%"
	}
	query += `)
		SELECT id, name, "hostPattern", "isEnabled", "folderId", "createdAt", "updatedAt", "lastUsedAt",
		       "projectId", "envSlug", "envId", "envName"
		FROM w`
	if filter.Limit > 0 {
		query += ` WHERE rank >= @from AND rank < @to`
		args["from"], args["to"] = filter.Offset+1, filter.Offset+1+filter.Limit
	}
	query += ` ORDER BY name ` + direction
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, query, args)
	if err != nil {
		return nil, dbErr("ListForDashboard", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[dashboardRow])
	if err != nil {
		return nil, dbErr("ListForDashboard", err)
	}
	entries := make([]DashboardEntry, len(found))
	for i := range found {
		entries[i] = DashboardEntry{Service: found[i].model(), EnvironmentID: found[i].EnvID, EnvironmentName: found[i].EnvName}
	}
	return entries, nil
}

// CountNames does not hide environments scheduled for deletion, as the TS count does not.
func (s *postgres) CountNames(ctx context.Context, folderIDs []string, search string) (int, error) {
	query := `SELECT COUNT(DISTINCT name) FROM proxied_services WHERE "folderId" = ANY(@folderIds::uuid[])`
	args := pgx.NamedArgs{"folderIds": folderIDs}
	if search != "" {
		query += ` AND name ILIKE @search`
		args["search"] = "%" + sqlfilter.EscapeLike(search) + "%"
	}
	var count int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, query, args).Scan(&count); err != nil {
		return 0, dbErr("CountNames", err)
	}
	return count, nil
}
