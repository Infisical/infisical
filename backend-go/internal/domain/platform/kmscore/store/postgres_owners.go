package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func ownersErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query KMS key owner").WithErrf("kmscore.%s: %w", op, err)
}

// claim sets a key column that is still NULL and reports whether a row changed.
// table and column are constants of this file, never caller input.
func claim(ctx context.Context, conn pgtx.Conn, table, column string, id, value any, op string) (bool, error) {
	tag, err := conn.Writer().Exec(ctx,
		`UPDATE `+table+` SET "`+column+`" = @value WHERE id = @id AND "`+column+`" IS NULL`,
		pgx.NamedArgs{"id": id, "value": value})
	if err != nil {
		return false, ownersErr(op, err)
	}
	return tag.RowsAffected() > 0, nil
}

func exists(ctx context.Context, conn pgtx.Conn, query string, args pgx.NamedArgs, op string) (bool, error) {
	var found bool
	if err := conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT EXISTS (`+query+`)`, args).Scan(&found); err != nil {
		return false, ownersErr(op, err)
	}
	return found, nil
}

type postgresOrganizationKeys struct {
	conn pgtx.Conn
}

// NewPostgresOrganizationKeys returns the OrganizationKeyStore over the key columns of organizations.
func NewPostgresOrganizationKeys(conn pgtx.Conn) OrganizationKeyStore {
	return &postgresOrganizationKeys{conn: conn}
}

func (s *postgresOrganizationKeys) Find(ctx context.Context, orgID uuid.UUID) (*models.OrganizationKey, error) {
	key := &models.OrganizationKey{}
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT id, "kmsDefaultKeyId", "kmsEncryptedDataKey" FROM organizations WHERE id = @id`,
		pgx.NamedArgs{"id": orgID}).Scan(&key.OrgID, &key.KmsKeyID, &key.EncryptedDataKey)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see OrganizationKeyStore
	}
	if err != nil {
		return nil, ownersErr("OrganizationKeys.Find", err)
	}
	return key, nil
}

func (s *postgresOrganizationKeys) ClaimKmsKey(ctx context.Context, key *models.OrganizationKey) (bool, error) {
	if key.KmsKeyID == nil {
		return false, errors.New("the organization key has no kmsDefaultKeyId to claim")
	}
	return claim(ctx, s.conn, "organizations", "kmsDefaultKeyId", key.OrgID, *key.KmsKeyID, "OrganizationKeys.ClaimKmsKey")
}

func (s *postgresOrganizationKeys) ClaimDataKey(ctx context.Context, key *models.OrganizationKey) (bool, error) {
	if key.EncryptedDataKey == nil {
		return false, errors.New("the organization key has no kmsEncryptedDataKey to claim")
	}
	return claim(ctx, s.conn, "organizations", "kmsEncryptedDataKey", key.OrgID, key.EncryptedDataKey, "OrganizationKeys.ClaimDataKey")
}

func (s *postgresOrganizationKeys) ReferencesKey(ctx context.Context, kmsKeyID uuid.UUID) (bool, error) {
	return exists(ctx, s.conn, `SELECT 1 FROM organizations WHERE "kmsDefaultKeyId" = @id`,
		pgx.NamedArgs{"id": kmsKeyID}, "OrganizationKeys.ReferencesKey")
}

func (s *postgresOrganizationKeys) IsOrganization(ctx context.Context, id string) (bool, error) {
	orgID, err := uuid.Parse(id)
	if err != nil {
		return false, nil
	}
	return exists(ctx, s.conn, `SELECT 1 FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": orgID}, "OrganizationKeys.IsOrganization")
}

type postgresProjectKeys struct {
	conn pgtx.Conn
}

// NewPostgresProjectKeys returns the ProjectKeyStore over the key columns of projects.
func NewPostgresProjectKeys(conn pgtx.Conn) ProjectKeyStore { return &postgresProjectKeys{conn: conn} }

func (s *postgresProjectKeys) Find(ctx context.Context, projectID string) (*models.ProjectKey, error) {
	key := &models.ProjectKey{}
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT id, "orgId", "kmsSecretManagerKeyId", "kmsSecretManagerEncryptedDataKey", "kmsCertificateKeyId"
		FROM projects WHERE id = @id AND "deleteAfter" IS NULL`,
		pgx.NamedArgs{"id": projectID}).Scan(&key.ProjectID, &key.OrgID, &key.KmsKeyID, &key.EncryptedDataKey, &key.CertificateKmsKeyID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see ProjectKeyStore
	}
	if err != nil {
		return nil, ownersErr("ProjectKeys.Find", err)
	}
	return key, nil
}

func (s *postgresProjectKeys) ClaimKmsKey(ctx context.Context, key *models.ProjectKey) (bool, error) {
	if key.KmsKeyID == nil {
		return false, errors.New("the project key has no kmsSecretManagerKeyId to claim")
	}
	return claim(ctx, s.conn, "projects", "kmsSecretManagerKeyId", key.ProjectID, *key.KmsKeyID, "ProjectKeys.ClaimKmsKey")
}

func (s *postgresProjectKeys) ClaimDataKey(ctx context.Context, key *models.ProjectKey) (bool, error) {
	if key.EncryptedDataKey == nil {
		return false, errors.New("the project key has no kmsSecretManagerEncryptedDataKey to claim")
	}
	return claim(ctx, s.conn, "projects", "kmsSecretManagerEncryptedDataKey", key.ProjectID, key.EncryptedDataKey, "ProjectKeys.ClaimDataKey")
}

func (s *postgresProjectKeys) ClaimCertificateKey(ctx context.Context, key *models.ProjectKey) (bool, error) {
	if key.CertificateKmsKeyID == nil {
		return false, errors.New("the project key has no kmsCertificateKeyId to claim")
	}
	return claim(ctx, s.conn, "projects", "kmsCertificateKeyId", key.ProjectID, *key.CertificateKmsKeyID, "ProjectKeys.ClaimCertificateKey")
}

func (s *postgresProjectKeys) SwitchKey(ctx context.Context, key *models.ProjectKey, expectedKmsKeyID uuid.UUID) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `
		UPDATE projects SET "kmsSecretManagerKeyId" = @kmsKeyId, "kmsSecretManagerEncryptedDataKey" = @dataKey
		WHERE id = @id AND "kmsSecretManagerKeyId" = @expected`,
		pgx.NamedArgs{"id": key.ProjectID, "kmsKeyId": key.KmsKeyID, "dataKey": key.EncryptedDataKey, "expected": expectedKmsKeyID})
	if err != nil {
		return false, ownersErr("ProjectKeys.SwitchKey", err)
	}
	return tag.RowsAffected() > 0, nil
}

func (s *postgresProjectKeys) Save(ctx context.Context, key *models.ProjectKey) error {
	_, err := s.conn.Writer().Exec(ctx, `
		UPDATE projects SET "kmsSecretManagerKeyId" = @kmsKeyId, "kmsSecretManagerEncryptedDataKey" = @dataKey WHERE id = @id`,
		pgx.NamedArgs{"id": key.ProjectID, "kmsKeyId": key.KmsKeyID, "dataKey": key.EncryptedDataKey})
	if err != nil {
		return ownersErr("ProjectKeys.Save", err)
	}
	return nil
}

func (s *postgresProjectKeys) ReferencesKey(ctx context.Context, kmsKeyID uuid.UUID) (bool, error) {
	return exists(ctx, s.conn, `SELECT 1 FROM projects WHERE "kmsSecretManagerKeyId" = @id OR "kmsCertificateKeyId" = @id`,
		pgx.NamedArgs{"id": kmsKeyID}, "ProjectKeys.ReferencesKey")
}

func (s *postgresProjectKeys) FindWrappedDataKeys(ctx context.Context, kmsKeyID uuid.UUID) ([][]byte, error) {
	const op = "ProjectKeys.FindWrappedDataKeys"
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT "kmsSecretManagerEncryptedDataKey" FROM projects
		WHERE "kmsSecretManagerKeyId" = @id AND "kmsSecretManagerEncryptedDataKey" IS NOT NULL`, pgx.NamedArgs{"id": kmsKeyID})
	if err != nil {
		return nil, ownersErr(op, err)
	}
	dataKeys, err := pgx.CollectRows(rows, pgx.RowTo[[]byte])
	if err != nil {
		return nil, ownersErr(op, err)
	}
	return dataKeys, nil
}

func (s *postgresProjectKeys) FindOrgIDIncludingPendingDeletion(ctx context.Context, projectID string) (string, error) {
	var orgID uuid.UUID
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", ownersErr("ProjectKeys.FindOrgIDIncludingPendingDeletion", err)
	}
	return orgID.String(), nil
}
