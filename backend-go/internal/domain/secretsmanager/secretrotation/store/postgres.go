package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the secret_rotations_v2 table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

// The folder path is rebuilt from secret_folders by walking parents up to the environment root,
// whose own name never appears in the path.
const selectExpanded = `
	SELECT r.id, r.name, r.description, r.type, r.parameters, r."secretsMapping",
		r."encryptedGeneratedCredentials", r."isAutoRotationEnabled", r."activeIndex", r."rotationInterval",
		r."rotateAtUtc", r."rotationStatus", r."lastRotationAttemptedAt", r."lastRotatedAt",
		r."encryptedLastRotationMessage", r."lastRotationJobId", r."nextRotationAt", r."isLastRotationManual",
		r."createdAt", r."updatedAt", r."folderId",
		e.id AS "envId", e.slug AS "envSlug", e.name AS "envName", e."projectId",
		c.id AS "connectionId", c.name AS "connectionName", c.app AS "connectionApp", c."orgId" AS "connectionOrgId",
		(WITH RECURSIVE up AS (
			SELECT f.id, f."parentId", f.name, 0 AS depth FROM secret_folders f WHERE f.id = r."folderId"
			UNION ALL
			SELECT p.id, p."parentId", p.name, up.depth + 1 FROM secret_folders p JOIN up ON p.id = up."parentId"
		)
		SELECT '/' || COALESCE(string_agg(name, '/' ORDER BY depth DESC) FILTER (WHERE "parentId" IS NOT NULL), '')
		FROM up) AS "folderPath"
	FROM secret_rotations_v2 r
	JOIN secret_folders sf ON sf.id = r."folderId"
	JOIN project_environments e ON e.id = sf."envId" AND e."deleteAfter" IS NULL
	JOIN projects p ON p.id = e."projectId" AND p."deleteAfter" IS NULL
	JOIN app_connections c ON c.id = r."connectionId"`

type row struct {
	ID                            uuid.UUID  `db:"id"`
	Name                          string     `db:"name"`
	Description                   *string    `db:"description"`
	Type                          string     `db:"type"`
	Parameters                    []byte     `db:"parameters"`
	SecretsMapping                []byte     `db:"secretsMapping"`
	EncryptedGeneratedCredentials []byte     `db:"encryptedGeneratedCredentials"`
	IsAutoRotationEnabled         bool       `db:"isAutoRotationEnabled"`
	ActiveIndex                   int        `db:"activeIndex"`
	RotationInterval              int        `db:"rotationInterval"`
	RotateAtUTC                   []byte     `db:"rotateAtUtc"`
	RotationStatus                string     `db:"rotationStatus"`
	LastRotationAttemptedAt       time.Time  `db:"lastRotationAttemptedAt"`
	LastRotatedAt                 time.Time  `db:"lastRotatedAt"`
	EncryptedLastRotationMessage  []byte     `db:"encryptedLastRotationMessage"`
	LastRotationJobID             *string    `db:"lastRotationJobId"`
	NextRotationAt                *time.Time `db:"nextRotationAt"`
	IsLastRotationManual          bool       `db:"isLastRotationManual"`
	CreatedAt                     time.Time  `db:"createdAt"`
	UpdatedAt                     time.Time  `db:"updatedAt"`
	FolderID                      uuid.UUID  `db:"folderId"`
	EnvID                         uuid.UUID  `db:"envId"`
	EnvSlug                       string     `db:"envSlug"`
	EnvName                       string     `db:"envName"`
	ProjectID                     string     `db:"projectId"`
	ConnectionID                  uuid.UUID  `db:"connectionId"`
	ConnectionName                string     `db:"connectionName"`
	ConnectionApp                 string     `db:"connectionApp"`
	ConnectionOrgID               uuid.UUID  `db:"connectionOrgId"`
	FolderPath                    string     `db:"folderPath"`
}

type rotateAtJSON struct {
	Hours   int `json:"hours"`
	Minutes int `json:"minutes"`
}

func (r *row) model() (*models.Rotation, error) {
	mapping, err := models.ParseSecretsMapping(r.SecretsMapping)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to read secret rotation").WithErrf("secretrotation: secretsMapping of %s: %w", r.ID, err)
	}
	var at rotateAtJSON
	if len(r.RotateAtUTC) > 0 {
		if err := json.Unmarshal(r.RotateAtUTC, &at); err != nil {
			return nil, errutil.DatabaseErr("Failed to read secret rotation").WithErrf("secretrotation: rotateAtUtc of %s: %w", r.ID, err)
		}
	}
	return models.Restore(models.Record{
		ID: r.ID, Name: r.Name, Description: r.Description, Type: models.Type(r.Type),
		Parameters: r.Parameters, SecretsMapping: mapping,
		EncryptedGeneratedCredentials: r.EncryptedGeneratedCredentials,
		IsAutoRotationEnabled:         r.IsAutoRotationEnabled, ActiveIndex: r.ActiveIndex,
		RotationInterval: r.RotationInterval, RotateAt: models.RotateAtUTC{Hours: at.Hours, Minutes: at.Minutes},
		Status: models.Status(r.RotationStatus), LastRotationAttemptedAt: r.LastRotationAttemptedAt,
		LastRotatedAt: r.LastRotatedAt, EncryptedLastRotationMessage: r.EncryptedLastRotationMessage,
		LastRotationJobID: r.LastRotationJobID, NextRotationAt: r.NextRotationAt,
		IsLastRotationManual: r.IsLastRotationManual, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		Location: models.Location{
			ProjectID: r.ProjectID, EnvID: r.EnvID, EnvSlug: r.EnvSlug, EnvName: r.EnvName,
			FolderID: r.FolderID, FolderPath: r.FolderPath,
		},
		Connection: models.Connection{ID: r.ConnectionID, Name: r.ConnectionName, App: r.ConnectionApp, OrgID: r.ConnectionOrgID},
	}), nil
}

func many(rows pgx.Rows, queryErr error, op string) ([]*models.Rotation, error) {
	if queryErr != nil {
		return nil, errutil.DatabaseErr("Failed to query secret rotations").WithErrf("%s: %w", op, queryErr)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query secret rotations").WithErrf("%s: %w", op, err)
	}
	rotations := make([]*models.Rotation, len(found))
	for i := range found {
		if rotations[i], err = found[i].model(); err != nil {
			return nil, err
		}
	}
	return rotations, nil
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Rotation, error) {
	found, err := many(rows, queryErr, op)
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

func writeArgs(rec *models.Record) pgx.NamedArgs {
	rotateAt, _ := json.Marshal(rotateAtJSON{Hours: rec.RotateAt.Hours, Minutes: rec.RotateAt.Minutes})
	return pgx.NamedArgs{
		"id": rec.ID, "name": rec.Name, "description": rec.Description, "type": string(rec.Type),
		"parameters": string(rec.Parameters), "secretsMapping": string(rec.SecretsMapping.JSON()),
		"encryptedGeneratedCredentials": rec.EncryptedGeneratedCredentials,
		"isAutoRotationEnabled":         rec.IsAutoRotationEnabled, "activeIndex": rec.ActiveIndex,
		"folderId": rec.Location.FolderID, "connectionId": rec.Connection.ID,
		"rotationInterval": rec.RotationInterval, "rotateAtUtc": string(rotateAt),
		"rotationStatus": string(rec.Status), "lastRotationAttemptedAt": rec.LastRotationAttemptedAt,
		"lastRotatedAt": rec.LastRotatedAt, "encryptedLastRotationMessage": rec.EncryptedLastRotationMessage,
		"lastRotationJobId": rec.LastRotationJobID, "nextRotationAt": rec.NextRotationAt,
		"isLastRotationManual": rec.IsLastRotationManual,
	}
}

func (s *postgres) Create(ctx context.Context, rotation *models.Rotation) (*models.Rotation, error) {
	rec := rotation.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO secret_rotations_v2 (id, name, description, type, parameters, "secretsMapping",
			"encryptedGeneratedCredentials", "isAutoRotationEnabled", "activeIndex", "folderId", "connectionId",
			"rotationInterval", "rotateAtUtc", "rotationStatus", "lastRotationAttemptedAt", "lastRotatedAt",
			"encryptedLastRotationMessage", "lastRotationJobId", "nextRotationAt", "isLastRotationManual")
		VALUES (@id, @name, @description, @type, @parameters::jsonb, @secretsMapping::jsonb,
			@encryptedGeneratedCredentials, @isAutoRotationEnabled, @activeIndex, @folderId, @connectionId,
			@rotationInterval, @rotateAtUtc::jsonb, @rotationStatus, @lastRotationAttemptedAt, @lastRotatedAt,
			@encryptedLastRotationMessage, @lastRotationJobId, @nextRotationAt, @isLastRotationManual)`, writeArgs(&rec))
	if err != nil {
		if isNameTaken(err) {
			return nil, ErrNameTaken
		}
		return nil, errutil.DatabaseErr("Failed to create secret rotation").WithErrf("secretrotation.Create: %w", err)
	}
	return s.find(ctx, pgtx.Primary, `r.id = @id`, pgx.NamedArgs{"id": rec.ID}, "secretrotation.Create")
}

func (s *postgres) find(ctx context.Context, from pgtx.ReadFrom, where string, args pgx.NamedArgs, op string) (*models.Rotation, error) {
	rows, err := s.conn.Reader(from).Query(ctx, selectExpanded+` WHERE `+where+` LIMIT 1`, args)
	return one(rows, err, op)
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Rotation, error) {
	return s.find(ctx, pgtx.Replica, `r.id = @id`, pgx.NamedArgs{"id": id}, "secretrotation.FindByID")
}

func (s *postgres) FindByName(ctx context.Context, folderID uuid.UUID, name string) (*models.Rotation, error) {
	return s.find(ctx, pgtx.Replica, `r."folderId" = @folderId AND r.name = @name`,
		pgx.NamedArgs{"folderId": folderID, "name": name}, "secretrotation.FindByName")
}

func (s *postgres) ListByProject(ctx context.Context, projectID string, rotationType *models.Type) ([]*models.Rotation, error) {
	where, args := ` WHERE e."projectId" = @projectId`, pgx.NamedArgs{"projectId": projectID}
	if rotationType != nil {
		where += ` AND r.type = @type`
		args["type"] = string(*rotationType)
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, selectExpanded+where+` ORDER BY r."createdAt" ASC, r.id ASC`, args)
	return many(rows, err, "secretrotation.ListByProject")
}

func (s *postgres) CountByProject(ctx context.Context, projectID string) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT count(*) FROM secret_rotations_v2 r
		JOIN secret_folders f ON f.id = r."folderId"
		JOIN project_environments e ON e.id = f."envId"
		WHERE e."projectId" = @projectId`, pgx.NamedArgs{"projectId": projectID}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count secret rotations").WithErrf("secretrotation.CountByProject: %w", err)
	}
	return count, nil
}

func (s *postgres) ListDue(ctx context.Context, rotateBy time.Time) ([]*models.Rotation, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, selectExpanded+`
		WHERE r."isAutoRotationEnabled" = true AND r."nextRotationAt" IS NOT NULL AND r."nextRotationAt" <= @rotateBy
		ORDER BY r."nextRotationAt" ASC, r.id ASC`, pgx.NamedArgs{"rotateBy": rotateBy})
	return many(rows, err, "secretrotation.ListDue")
}

func (s *postgres) Save(ctx context.Context, rotation *models.Rotation) (*models.Rotation, error) {
	rec := rotation.Record()
	tag, err := s.conn.Writer().Exec(ctx, `
		UPDATE secret_rotations_v2 SET name = @name, description = @description, parameters = @parameters::jsonb,
			"secretsMapping" = @secretsMapping::jsonb, "encryptedGeneratedCredentials" = @encryptedGeneratedCredentials,
			"isAutoRotationEnabled" = @isAutoRotationEnabled, "activeIndex" = @activeIndex, "folderId" = @folderId,
			"connectionId" = @connectionId, "rotationInterval" = @rotationInterval, "rotateAtUtc" = @rotateAtUtc::jsonb,
			"rotationStatus" = @rotationStatus, "lastRotationAttemptedAt" = @lastRotationAttemptedAt,
			"lastRotatedAt" = @lastRotatedAt, "encryptedLastRotationMessage" = @encryptedLastRotationMessage,
			"lastRotationJobId" = @lastRotationJobId, "nextRotationAt" = @nextRotationAt,
			"isLastRotationManual" = @isLastRotationManual, "updatedAt" = now()
		WHERE id = @id`, writeArgs(&rec))
	if err != nil {
		if isNameTaken(err) {
			return nil, ErrNameTaken
		}
		return nil, errutil.DatabaseErr("Failed to update secret rotation").WithErrf("secretrotation.Save: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return nil, nil //nolint:nilnil // see Store
	}
	return s.find(ctx, pgtx.Primary, `r.id = @id`, pgx.NamedArgs{"id": rec.ID}, "secretrotation.Save")
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM secret_rotations_v2 WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return errutil.DatabaseErr("Failed to delete secret rotation").WithErrf("secretrotation.Delete: %w", err)
	}
	return nil
}

func (s *postgres) AddSecretMappings(ctx context.Context, rotationID uuid.UUID, secretIDs []uuid.UUID) error {
	if len(secretIDs) == 0 {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO secret_rotation_v2_secret_mappings ("rotationId", "secretId")
		SELECT @rotationId, s FROM unnest(@secretIds::uuid[]) WITH ORDINALITY AS t(s, n) ORDER BY n`,
		pgx.NamedArgs{"rotationId": rotationID, "secretIds": secretIDs})
	if err != nil {
		return errutil.DatabaseErr("Failed to map secret rotation secrets").WithErrf("secretrotation.AddSecretMappings: %w", err)
	}
	return nil
}

func (s *postgres) MappedSecretIDs(ctx context.Context, rotationID uuid.UUID) ([]uuid.UUID, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT "secretId" FROM secret_rotation_v2_secret_mappings WHERE "rotationId" = @rotationId`,
		pgx.NamedArgs{"rotationId": rotationID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to read secret rotation secrets").WithErrf("secretrotation.MappedSecretIDs: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, errutil.DatabaseErr("Failed to read secret rotation secrets").WithErrf("secretrotation.MappedSecretIDs: %w", err)
	}
	return ids, nil
}

func isNameTaken(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "secret_rotations_v2_folderid_name_unique"
}

func (s *postgres) LockFolder(ctx context.Context, folderID uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock(@lock)`,
		pgx.NamedArgs{"lock": keystore.PgLockSecretRotationV2Creation(folderID.String())}); err != nil {
		return errutil.DatabaseErr("Failed to lock secret folder").WithErrf("secretrotation.LockFolder(folder=%s): %w", folderID, err)
	}
	return nil
}

func (s *postgres) ExistingIDs(ctx context.Context, ids []uuid.UUID) (map[string]bool, error) {
	existing := map[string]bool{}
	if len(ids) == 0 {
		return existing, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT id FROM secret_rotations_v2 WHERE id = ANY(@ids)`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret rotations").WithErrf("secretrotation.ExistingIDs: %w", err)
	}
	ids, err = pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret rotations").WithErrf("secretrotation.ExistingIDs: %w", err)
	}
	for _, id := range ids {
		existing[id.String()] = true
	}
	return existing, nil
}
