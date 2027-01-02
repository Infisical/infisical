package store

import (
	"context"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgresKeys struct {
	conn pgtx.Conn
}

// NewPostgresKeys returns the KeyStore over kms_keys, internal_kms and external_kms.
func NewPostgresKeys(conn pgtx.Conn) KeyStore { return &postgresKeys{conn: conn} }

const keyColumns = `k.id, k.name, k.description, k."orgId", k."projectId", k."keyUsage", k."isDisabled", k."isReserved",
	k."isExportable", k."hasDeleteProtection", k."isPublicKeyPublished", k."kmipMetadata", k."createdAt", k."updatedAt",
	i.id AS "internalKmsId", i."encryptedKey" AS "internalKmsEncryptedKey",
	i."encryptionAlgorithm" AS "internalKmsEncryptionAlgorithm", i.version AS "internalKmsVersion"`

const externalColumns = `, e.id AS "externalKmsId", e.provider AS "externalKmsProvider",
	e."encryptedProviderInputs" AS "externalKmsEncryptedProviderInputs", e.status AS "externalKmsStatus",
	e."statusDetails" AS "externalKmsStatusDetails", e."providerInputsVersion" AS "externalKmsProviderInputsVersion"`

const selectKeys = `SELECT ` + keyColumns + externalColumns + `
	FROM kms_keys k
	LEFT JOIN internal_kms i ON i."kmsKeyId" = k.id
	LEFT JOIN external_kms e ON e."kmsKeyId" = k.id`

type keyRow struct {
	ID                   uuid.UUID `db:"id"`
	Name                 string    `db:"name"`
	Description          *string   `db:"description"`
	OrgID                uuid.UUID `db:"orgId"`
	ProjectID            *string   `db:"projectId"`
	KeyUsage             string    `db:"keyUsage"`
	IsDisabled           *bool     `db:"isDisabled"`
	IsReserved           *bool     `db:"isReserved"`
	IsExportable         bool      `db:"isExportable"`
	HasDeleteProtection  bool      `db:"hasDeleteProtection"`
	IsPublicKeyPublished bool      `db:"isPublicKeyPublished"`
	KmipMetadata         []byte    `db:"kmipMetadata"`
	CreatedAt            time.Time `db:"createdAt"`
	UpdatedAt            time.Time `db:"updatedAt"`

	InternalKmsID                  *uuid.UUID `db:"internalKmsId"`
	InternalKmsEncryptedKey        []byte     `db:"internalKmsEncryptedKey"`
	InternalKmsEncryptionAlgorithm *string    `db:"internalKmsEncryptionAlgorithm"`
	InternalKmsVersion             *int       `db:"internalKmsVersion"`

	ExternalKmsID                      *uuid.UUID `db:"externalKmsId"`
	ExternalKmsProvider                *string    `db:"externalKmsProvider"`
	ExternalKmsEncryptedProviderInputs []byte     `db:"externalKmsEncryptedProviderInputs"`
	ExternalKmsStatus                  *string    `db:"externalKmsStatus"`
	ExternalKmsStatusDetails           *string    `db:"externalKmsStatusDetails"`
	ExternalKmsProviderInputsVersion   *int       `db:"externalKmsProviderInputsVersion"`

	TotalCount int `db:"total_count"`
}

func (r *keyRow) model() *models.KmsKey {
	key := &models.KmsKey{
		ID: r.ID, Name: r.Name, Description: r.Description, OrgID: r.OrgID, ProjectID: r.ProjectID,
		KeyUsage: models.KeyUsage(r.KeyUsage), IsDisabled: r.IsDisabled != nil && *r.IsDisabled,
		IsReserved: r.IsReserved != nil && *r.IsReserved, IsExportable: r.IsExportable,
		HasDeleteProtection: r.HasDeleteProtection, IsPublicKeyPublished: r.IsPublicKeyPublished,
		KmipMetadata: r.KmipMetadata, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
	if r.InternalKmsID != nil {
		key.Internal = &models.InternalKeyMaterial{
			ID: *r.InternalKmsID, EncryptedKey: r.InternalKmsEncryptedKey,
			Algorithm: *r.InternalKmsEncryptionAlgorithm, Version: *r.InternalKmsVersion,
		}
	}
	if r.ExternalKmsID != nil {
		version := models.ProviderInputsVersionLegacy
		if r.ExternalKmsProviderInputsVersion != nil {
			version = *r.ExternalKmsProviderInputsVersion
		}
		key.External = &models.ExternalKeyConfig{
			ID: *r.ExternalKmsID, Provider: *r.ExternalKmsProvider,
			EncryptedProviderInputs: r.ExternalKmsEncryptedProviderInputs, ProviderInputsVersion: version,
			Status: r.ExternalKmsStatus, StatusDetails: r.ExternalKmsStatusDetails,
		}
	}
	return key
}

func keysErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query KMS keys").WithErrf("kmscore.%s: %w", op, err)
}

func collectKeys(rows pgx.Rows, queryErr error, op string) ([]*models.KmsKey, []keyRow, error) {
	if queryErr != nil {
		return nil, nil, keysErr(op, queryErr)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByNameLax[keyRow])
	if err != nil {
		return nil, nil, keysErr(op, err)
	}
	keys := make([]*models.KmsKey, len(found))
	for i := range found {
		keys[i] = found[i].model()
	}
	return keys, found, nil
}

func (s *postgresKeys) find(ctx context.Context, q pg.Querier, filter KeyFilter, op string) ([]*models.KmsKey, error) {
	if filter.IDs != nil && len(filter.IDs) == 0 {
		return nil, nil
	}
	var where []string
	args := pgx.NamedArgs{}
	add := func(condition, name string, value any) {
		where = append(where, condition)
		if name != "" {
			args[name] = value
		}
	}
	if filter.ID != nil {
		add(`k.id = @id`, "id", *filter.ID)
	}
	if filter.IDs != nil {
		add(`k.id = ANY(@ids)`, "ids", filter.IDs)
	}
	if filter.OrgID != nil {
		add(`k."orgId" = @orgId`, "orgId", *filter.OrgID)
	}
	if filter.NoProject {
		add(`k."projectId" IS NULL`, "", nil)
	} else if filter.ProjectID != nil {
		add(`k."projectId" = @projectId`, "projectId", *filter.ProjectID)
	}
	if filter.Name != nil {
		add(`k.name = @name`, "name", *filter.Name)
	}
	if filter.IsReserved != nil {
		add(`k."isReserved" = @isReserved`, "isReserved", *filter.IsReserved)
	}
	if filter.KeyUsage != nil {
		add(`k."keyUsage" = @keyUsage`, "keyUsage", string(*filter.KeyUsage))
	}
	if filter.IsExternal != nil {
		if *filter.IsExternal {
			add(`e.id IS NOT NULL`, "", nil)
		} else {
			add(`e.id IS NULL`, "", nil)
		}
	}
	query := selectKeys
	if len(where) > 0 {
		query += ` WHERE ` + strings.Join(where, ` AND `)
	}
	rows, err := q.Query(ctx, query+` ORDER BY k."createdAt" ASC`, args)
	keys, _, err := collectKeys(rows, err, op)
	return keys, err
}

func (s *postgresKeys) Find(ctx context.Context, filter KeyFilter) ([]*models.KmsKey, error) {
	return s.find(ctx, s.conn.Reader(pgtx.Replica), filter, "Keys.Find")
}

func (s *postgresKeys) FindByID(ctx context.Context, id uuid.UUID) (*models.KmsKey, error) {
	keys, err := s.find(ctx, s.conn.Reader(pgtx.Replica), KeyFilter{ID: &id}, "Keys.FindByID")
	if err != nil || len(keys) == 0 {
		return nil, err
	}
	return keys[0], nil
}

func (s *postgresKeys) FindForUpdate(ctx context.Context, id uuid.UUID) (*models.KmsKey, error) {
	w := s.conn.Writer()
	for _, lock := range []string{
		`SELECT id FROM kms_keys WHERE id = @id FOR UPDATE`,
		`SELECT id FROM internal_kms WHERE "kmsKeyId" = @id FOR UPDATE`,
	} {
		if _, err := w.Exec(ctx, lock, pgx.NamedArgs{"id": id}); err != nil {
			return nil, keysErr("Keys.FindForUpdate", err)
		}
	}
	keys, err := s.find(ctx, w, KeyFilter{ID: &id}, "Keys.FindForUpdate")
	if err != nil || len(keys) == 0 {
		return nil, err
	}
	return keys[0], nil
}

func (s *postgresKeys) FindPublishedByID(ctx context.Context, id uuid.UUID) (*models.KmsKey, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, selectKeys+`
		JOIN projects p ON p.id = k."projectId"
		WHERE k.id = @id AND k."isPublicKeyPublished" = true AND p."deleteAfter" IS NULL
		LIMIT 1`, pgx.NamedArgs{"id": id})
	keys, _, err := collectKeys(rows, err, "Keys.FindPublishedByID")
	if err != nil || len(keys) == 0 {
		return nil, err
	}
	return keys[0], nil
}

// projectKeyOrderColumns are the columns ListProjectKeys may order by.
var projectKeyOrderColumns = map[string]string{"name": `k.name`, "createdAt": `k."createdAt"`, "updatedAt": `k."updatedAt"`}

func escapeLike(value string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(value)
}

func (s *postgresKeys) ListProjectKeys(ctx context.Context, query KeyPageQuery) ([]*models.KmsKey, int, error) {
	const op = "Keys.ListProjectKeys"
	orderBy, ok := projectKeyOrderColumns[query.OrderBy]
	if !ok {
		orderBy = projectKeyOrderColumns["name"]
	}
	direction := "ASC"
	if query.Descending {
		direction = "DESC"
	}
	filtered := ` FROM kms_keys k JOIN internal_kms i ON i."kmsKeyId" = k.id
		WHERE k."projectId" = @projectId AND k."isReserved" = false`
	args := pgx.NamedArgs{"projectId": query.ProjectID}
	if query.Search != "" {
		filtered += ` AND (k.name ILIKE @pattern OR k.id::text ILIKE @pattern)`
		args["pattern"] = "%" + escapeLike(query.Search) + "%"
	}
	page := `SELECT ` + keyColumns + `, count(*) OVER() AS total_count` + filtered + ` ORDER BY ` + orderBy + ` ` + direction
	if query.Limit > 0 {
		page += ` LIMIT @limit OFFSET @offset`
		args["limit"], args["offset"] = query.Limit, query.Offset
	}
	q := s.conn.Reader(pgtx.Replica)
	rows, err := q.Query(ctx, page, args)
	keys, found, err := collectKeys(rows, err, op)
	if err != nil {
		return nil, 0, err
	}
	if len(found) > 0 {
		return keys, found[0].TotalCount, nil
	}
	if query.Offset == 0 {
		return nil, 0, nil
	}
	// A page past the end carries no row to read the window count from.
	var total int
	if err := q.QueryRow(ctx, `SELECT count(k.id)`+filtered, args).Scan(&total); err != nil {
		return nil, 0, keysErr(op, err)
	}
	return nil, total, nil
}

func (s *postgresKeys) CountProjectKeysInOrg(ctx context.Context, orgID uuid.UUID, projectType string) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT count(k.id) FROM kms_keys k JOIN projects p ON p.id = k."projectId"
		WHERE p."orgId" = @orgId AND p."deleteAfter" IS NULL AND p.type = @type`,
		pgx.NamedArgs{"orgId": orgID, "type": projectType}).Scan(&count)
	if err != nil {
		return 0, keysErr("Keys.CountProjectKeysInOrg", err)
	}
	return count, nil
}

func (s *postgresKeys) CountExternalInOrgTree(ctx context.Context, orgID uuid.UUID) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT count(k.id) FROM kms_keys k JOIN external_kms e ON e."kmsKeyId" = k.id
		WHERE k."orgId" IN (
			SELECT o.id FROM organizations o, (SELECT COALESCE("rootOrgId", id) AS id FROM organizations WHERE id = @orgId) root
			WHERE o.id = root.id OR o."rootOrgId" = root.id
		)`, pgx.NamedArgs{"orgId": orgID}).Scan(&count)
	if err != nil {
		return 0, keysErr("Keys.CountExternalInOrgTree", err)
	}
	return count, nil
}

func (s *postgresKeys) Insert(ctx context.Context, key *models.KmsKey) error {
	const op = "Keys.Insert"
	w := s.conn.Writer()
	var kmipMetadata any
	if key.KmipMetadata != nil {
		kmipMetadata = string(key.KmipMetadata)
	}
	if _, err := w.Exec(ctx, `
		INSERT INTO kms_keys (id, name, description, "orgId", "projectId", "keyUsage", "isDisabled", "isReserved",
			"isExportable", "hasDeleteProtection", "isPublicKeyPublished", "kmipMetadata")
		VALUES (@id, @name, @description, @orgId, @projectId, @keyUsage, @isDisabled, @isReserved,
			@isExportable, @hasDeleteProtection, @isPublicKeyPublished, @kmipMetadata::jsonb)`,
		pgx.NamedArgs{
			"id": key.ID, "name": key.Name, "description": key.Description, "orgId": key.OrgID, "projectId": key.ProjectID,
			"keyUsage": string(key.KeyUsage), "isDisabled": key.IsDisabled, "isReserved": key.IsReserved,
			"isExportable": key.IsExportable, "hasDeleteProtection": key.HasDeleteProtection,
			"isPublicKeyPublished": key.IsPublicKeyPublished, "kmipMetadata": kmipMetadata,
		}); err != nil {
		return keysErr(op, err)
	}
	if in := key.Internal; in != nil {
		if _, err := w.Exec(ctx, `
			INSERT INTO internal_kms (id, "kmsKeyId", "encryptedKey", "encryptionAlgorithm", version)
			VALUES (@id, @kmsKeyId, @encryptedKey, @algorithm, @version)`,
			pgx.NamedArgs{"id": in.ID, "kmsKeyId": key.ID, "encryptedKey": in.EncryptedKey, "algorithm": in.Algorithm, "version": in.Version}); err != nil {
			return keysErr(op, err)
		}
	}
	if ex := key.External; ex != nil {
		if _, err := w.Exec(ctx, `
			INSERT INTO external_kms (id, "kmsKeyId", provider, "encryptedProviderInputs", "providerInputsVersion")
			VALUES (@id, @kmsKeyId, @provider, @inputs, @version)`,
			pgx.NamedArgs{"id": ex.ID, "kmsKeyId": key.ID, "provider": ex.Provider, "inputs": ex.EncryptedProviderInputs, "version": ex.ProviderInputsVersion}); err != nil {
			return keysErr(op, err)
		}
	}
	return nil
}

func (s *postgresKeys) Save(ctx context.Context, key *models.KmsKey) error {
	const op = "Keys.Save"
	w := s.conn.Writer()
	var kmipMetadata any
	if key.KmipMetadata != nil {
		kmipMetadata = string(key.KmipMetadata)
	}
	if _, err := w.Exec(ctx, `
		UPDATE kms_keys SET name = @name, description = @description, "isDisabled" = @isDisabled,
			"hasDeleteProtection" = @hasDeleteProtection, "isExportable" = @isExportable,
			"isPublicKeyPublished" = @isPublicKeyPublished, "kmipMetadata" = @kmipMetadata::jsonb
		WHERE id = @id`,
		pgx.NamedArgs{
			"id": key.ID, "name": key.Name, "description": key.Description, "isDisabled": key.IsDisabled,
			"hasDeleteProtection": key.HasDeleteProtection, "isExportable": key.IsExportable,
			"isPublicKeyPublished": key.IsPublicKeyPublished, "kmipMetadata": kmipMetadata,
		}); err != nil {
		return keysErr(op, err)
	}
	if in := key.Internal; in != nil {
		if _, err := w.Exec(ctx, `UPDATE internal_kms SET "encryptedKey" = @encryptedKey, version = @version WHERE id = @id`,
			pgx.NamedArgs{"id": in.ID, "encryptedKey": in.EncryptedKey, "version": in.Version}); err != nil {
			return keysErr(op, err)
		}
	}
	if ex := key.External; ex != nil {
		if _, err := w.Exec(ctx, `UPDATE external_kms SET "encryptedProviderInputs" = @inputs, "providerInputsVersion" = @version WHERE id = @id`,
			pgx.NamedArgs{"id": ex.ID, "inputs": ex.EncryptedProviderInputs, "version": ex.ProviderInputsVersion}); err != nil {
			return keysErr(op, err)
		}
	}
	return nil
}

func (s *postgresKeys) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM kms_keys WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return keysErr("Keys.Delete", err)
	}
	return nil
}

func (s *postgresKeys) DeleteMany(ctx context.Context, ids []uuid.UUID) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	tag, err := s.conn.Writer().Exec(ctx, `DELETE FROM kms_keys WHERE id = ANY(@ids)`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return 0, keysErr("Keys.DeleteMany", err)
	}
	return int(tag.RowsAffected()), nil
}

type postgresKeyVersions struct {
	conn pgtx.Conn
}

// NewPostgresKeyVersions returns the KeyVersionStore over internal_kms_key_version.
func NewPostgresKeyVersions(conn pgtx.Conn) KeyVersionStore { return &postgresKeyVersions{conn: conn} }

func (s *postgresKeyVersions) Insert(ctx context.Context, v *models.KeyVersion) error {
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO internal_kms_key_version (id, "internalKmsId", "encryptedKey", version)
		VALUES (@id, @internalKmsId, @encryptedKey, @version)`,
		pgx.NamedArgs{"id": v.ID, "internalKmsId": v.InternalKmsID, "encryptedKey": v.EncryptedKey, "version": v.Version})
	if err != nil {
		return keysErr("KeyVersions.Insert", err)
	}
	return nil
}

func (s *postgresKeyVersions) ListByInternalKmsID(ctx context.Context, internalKmsID uuid.UUID) ([]*models.KeyVersion, error) {
	const op = "KeyVersions.ListByInternalKmsID"
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT id, "internalKmsId", "encryptedKey", version FROM internal_kms_key_version WHERE "internalKmsId" = @id`,
		pgx.NamedArgs{"id": internalKmsID})
	if err != nil {
		return nil, keysErr(op, err)
	}
	versions, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (*models.KeyVersion, error) {
		v := &models.KeyVersion{}
		return v, row.Scan(&v.ID, &v.InternalKmsID, &v.EncryptedKey, &v.Version)
	})
	if err != nil {
		return nil, keysErr(op, err)
	}
	return versions, nil
}
