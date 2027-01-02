package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	avmodels "github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/hook/models"
	"github.com/infisical/api/internal/platform/crypto/hashing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type postgres struct{ conn pgtx.Conn }

// NewPostgres returns the Store backed by agent_vault_hooks and agent_vault_services.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, "projectId", name, description, url, "encryptedSecret", "createdAt", "updatedAt"`

type row struct {
	ID              uuid.UUID `db:"id"`
	ProjectID       string    `db:"projectId"`
	Name            string    `db:"name"`
	Description     *string   `db:"description"`
	URL             string    `db:"url"`
	EncryptedSecret []byte    `db:"encryptedSecret"`
	CreatedAt       time.Time `db:"createdAt"`
	UpdatedAt       time.Time `db:"updatedAt"`
}

func (r row) model() *models.Hook { return models.RestoreHook(models.HookRecord(r)) }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query agent vault hooks").WithErrf("hook.%s: %w", op, err)
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Hook, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if isUniqueViolation(err) {
		return nil, ErrNameTaken
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return r.model(), nil
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

const listWhere = ` WHERE "projectId" = @projectId AND (@term::text IS NULL OR name ILIKE @term OR url ILIKE @term)`

// List reads the primary, as the TS DAL does, so a list right after a write shows it.
func (s *postgres) List(ctx context.Context, f ListFilter) ([]*models.Hook, int, error) {
	var term *string
	if f.Search != "" {
		like := "%" + sqlfilter.EscapeLike(f.Search) + "%"
		term = &like
	}
	args := pgx.NamedArgs{"projectId": f.ProjectID, "term": term, "limit": f.Limit, "offset": f.Offset}
	q := s.conn.Reader(pgtx.Primary)
	var total int
	if err := q.QueryRow(ctx, `SELECT count(id) FROM agent_vault_hooks`+listWhere, args).Scan(&total); err != nil {
		return nil, 0, dbErr("List", err)
	}
	rows, err := q.Query(ctx, `SELECT `+columns+` FROM agent_vault_hooks`+listWhere+` ORDER BY name ASC LIMIT @limit OFFSET @offset`, args)
	if err != nil {
		return nil, 0, dbErr("List", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, 0, dbErr("List", err)
	}
	hooks := make([]*models.Hook, len(found))
	for i, r := range found {
		hooks[i] = r.model()
	}
	return hooks, total, nil
}

// FindByID reads the primary: it guards an update made right after.
func (s *postgres) FindByID(ctx context.Context, projectID string, id uuid.UUID) (*models.Hook, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT `+columns+` FROM agent_vault_hooks WHERE id = @id AND "projectId" = @projectId`,
		pgx.NamedArgs{"id": id, "projectId": projectID})
	return one(rows, err, "FindByID")
}

// FindByName reads the primary: it guards the write that follows.
func (s *postgres) FindByName(ctx context.Context, projectID, name string, excludeID *uuid.UUID) (*models.Hook, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT `+columns+` FROM agent_vault_hooks
		WHERE "projectId" = @projectId AND lower(name) = lower(@name) AND (@excludeId::uuid IS NULL OR id <> @excludeId) LIMIT 1`,
		pgx.NamedArgs{"projectId": projectID, "name": name, "excludeId": excludeID})
	return one(rows, err, "FindByName")
}

func (s *postgres) Create(ctx context.Context, h *models.Hook) (*models.Hook, error) {
	rows, err := s.conn.Writer().Query(ctx, `INSERT INTO agent_vault_hooks ("projectId", name, description, url, "encryptedSecret")
		VALUES (@projectId, @name, @description, @url, @secret) RETURNING `+columns, pgx.NamedArgs{
		"projectId": h.ProjectID(), "name": h.Name(), "description": h.Description(), "url": h.URL(), "secret": h.EncryptedSecret(),
	})
	return one(rows, err, "Create")
}

func (s *postgres) Update(ctx context.Context, h *models.Hook) (*models.Hook, error) {
	rows, err := s.conn.Writer().Query(ctx, `UPDATE agent_vault_hooks
		SET name = @name, description = @description, url = @url, "encryptedSecret" = @secret
		WHERE id = @id RETURNING `+columns, pgx.NamedArgs{
		"id": h.ID(), "name": h.Name(), "description": h.Description(), "url": h.URL(), "secret": h.EncryptedSecret(),
	})
	return one(rows, err, "Update")
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM agent_vault_hooks WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("Delete", err)
	}
	return nil
}

func (s *postgres) LockByID(ctx context.Context, projectID string, id uuid.UUID) (*models.Hook, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT `+columns+` FROM agent_vault_hooks WHERE id = @id AND "projectId" = @projectId FOR UPDATE`,
		pgx.NamedArgs{"id": id, "projectId": projectID})
	return one(rows, err, "LockByID")
}

type serviceRow struct {
	ID          uuid.UUID `db:"id"`
	Name        string    `db:"name"`
	Type        string    `db:"type"`
	HostPattern *string   `db:"hostPattern"`
	HookID      uuid.UUID `db:"hookId"`
}

func (r serviceRow) ref() models.ServiceRef {
	return models.ServiceRef{ID: r.ID, Name: r.Name, Type: models.ServiceType(r.Type), HostPattern: r.HostPattern}
}

func (s *postgres) FindUsedBy(ctx context.Context, hookIDs []uuid.UUID, reach avmodels.Reach) (map[uuid.UUID][]models.ServiceRef, error) {
	usedBy := map[uuid.UUID][]models.ServiceRef{}
	if len(hookIDs) == 0 || ReachesNothing(reach) {
		return usedBy, nil
	}
	query := `SELECT s.id, s.name, s.type, s."hostPattern", s."hookId" FROM agent_vault_services s
		WHERE s."hookId" = ANY(@hookIds) AND s."sessionId" IS NULL`
	args := pgx.NamedArgs{"hookIds": hookIDs}
	if !reach.AccessBundles.All {
		query += ` AND (EXISTS (SELECT 1 FROM agent_vault_access_bundle_services b
				WHERE b."serviceId" = s.id AND b."accessBundleId" = ANY(@bundleIds::uuid[]))
			OR s.id = ANY(@grantedIds::uuid[]))`
		args["bundleIds"] = nonNil(reach.AccessBundles.IDs)
		args["grantedIds"] = nonNil(reach.GrantedServices.IDs)
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, query+` ORDER BY s.name ASC`, args)
	if err != nil {
		return nil, dbErr("FindUsedBy", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[serviceRow])
	if err != nil {
		return nil, dbErr("FindUsedBy", err)
	}
	for _, r := range found {
		usedBy[r.HookID] = append(usedBy[r.HookID], r.ref())
	}
	return usedBy, nil
}

func nonNil(ids []string) []string {
	if ids == nil {
		return []string{}
	}
	return ids
}

func (s *postgres) LockServiceNames(ctx context.Context, projectID string) error {
	if err := s.conn.LockID(ctx, hashing.PgAdvisoryLockHashText("agent-vault-service-names:"+projectID)); err != nil {
		return dbErr("LockServiceNames", err)
	}
	return nil
}

func (s *postgres) LockServicesUsing(ctx context.Context, projectID string, hookID uuid.UUID) ([]models.ServiceRef, error) {
	rows, err := s.conn.Writer().Query(ctx, `SELECT id, name, type, "hostPattern", "hookId" FROM agent_vault_services
		WHERE "hookId" = @hookId AND "projectId" = @projectId AND "sessionId" IS NULL ORDER BY id ASC FOR NO KEY UPDATE`,
		pgx.NamedArgs{"hookId": hookID, "projectId": projectID})
	if err != nil {
		return nil, dbErr("LockServicesUsing", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[serviceRow])
	if err != nil {
		return nil, dbErr("LockServicesUsing", err)
	}
	refs := make([]models.ServiceRef, len(found))
	for i, r := range found {
		refs[i] = r.ref()
	}
	return refs, nil
}

func (s *postgres) DetachFromServices(ctx context.Context, serviceIDs []uuid.UUID) error {
	if len(serviceIDs) == 0 {
		return nil
	}
	if _, err := s.conn.Writer().Exec(ctx, `UPDATE agent_vault_services
		SET "hookId" = NULL, "hookMethods" = NULL, "hookPaths" = NULL, "hookTools" = NULL WHERE id = ANY(@ids)`,
		pgx.NamedArgs{"ids": serviceIDs}); err != nil {
		return dbErr("DetachFromServices", err)
	}
	return nil
}
