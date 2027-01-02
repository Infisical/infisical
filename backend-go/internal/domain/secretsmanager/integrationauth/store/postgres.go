package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the integration_auths table.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id::text AS id, "projectId", integration, "teamId", url, namespace, "accountId", metadata,
	algorithm, "keyEncoding", "accessExpiresAt", "encryptedAccess", "accessCiphertext", "accessIV", "accessTag",
	"encryptedAccessId", "accessIdCiphertext", "accessIdIV", "accessIdTag",
	"encryptedRefresh", "refreshCiphertext", "refreshIV", "refreshTag",
	"encryptedAwsAssumeIamRoleArn", "awsAssumeIamRoleArnCipherText", "awsAssumeIamRoleArnIV", "awsAssumeIamRoleArnTag",
	"createdAt", "updatedAt"`

type row struct {
	ID                 string     `db:"id"`
	ProjectID          string     `db:"projectId"`
	Integration        string     `db:"integration"`
	TeamID             *string    `db:"teamId"`
	URL                *string    `db:"url"`
	Namespace          *string    `db:"namespace"`
	AccountID          *string    `db:"accountId"`
	Metadata           []byte     `db:"metadata"`
	Algorithm          string     `db:"algorithm"`
	KeyEncoding        string     `db:"keyEncoding"`
	AccessExpiresAt    *time.Time `db:"accessExpiresAt"`
	EncryptedAccess    []byte     `db:"encryptedAccess"`
	AccessCiphertext   *string    `db:"accessCiphertext"`
	AccessIV           *string    `db:"accessIV"`
	AccessTag          *string    `db:"accessTag"`
	EncryptedAccessID  []byte     `db:"encryptedAccessId"`
	AccessIDCiphertext *string    `db:"accessIdCiphertext"`
	AccessIDIV         *string    `db:"accessIdIV"`
	AccessIDTag        *string    `db:"accessIdTag"`
	EncryptedRefresh   []byte     `db:"encryptedRefresh"`
	RefreshCiphertext  *string    `db:"refreshCiphertext"`
	RefreshIV          *string    `db:"refreshIV"`
	RefreshTag         *string    `db:"refreshTag"`
	EncryptedRoleARN   []byte     `db:"encryptedAwsAssumeIamRoleArn"`
	RoleARNCiphertext  *string    `db:"awsAssumeIamRoleArnCipherText"`
	RoleARNIV          *string    `db:"awsAssumeIamRoleArnIV"`
	RoleARNTag         *string    `db:"awsAssumeIamRoleArnTag"`
	CreatedAt          time.Time  `db:"createdAt"`
	UpdatedAt          time.Time  `db:"updatedAt"`
}

func sealed(kms []byte, ciphertext, iv, tag *string) models.Sealed {
	s := models.Sealed{KMS: kms}
	if ciphertext != nil && iv != nil && tag != nil {
		s.Legacy = &models.LegacyCiphertext{Ciphertext: *ciphertext, IV: *iv, Tag: *tag}
	}
	return s
}

func (r row) model() (*models.IntegrationAuth, error) {
	a := &models.IntegrationAuth{
		ID: r.ID, ProjectID: r.ProjectID, Integration: r.Integration, TeamID: r.TeamID, URL: r.URL,
		Namespace: r.Namespace, AccountID: r.AccountID, Algorithm: r.Algorithm, KeyEncoding: r.KeyEncoding,
		AccessExpiresAt: r.AccessExpiresAt, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		Access:     sealed(r.EncryptedAccess, r.AccessCiphertext, r.AccessIV, r.AccessTag),
		AccessID:   sealed(r.EncryptedAccessID, r.AccessIDCiphertext, r.AccessIDIV, r.AccessIDTag),
		Refresh:    sealed(r.EncryptedRefresh, r.RefreshCiphertext, r.RefreshIV, r.RefreshTag),
		AWSRoleARN: sealed(r.EncryptedRoleARN, r.RoleARNCiphertext, r.RoleARNIV, r.RoleARNTag),
	}
	if len(r.Metadata) > 0 && string(r.Metadata) != "null" {
		if err := json.Unmarshal(r.Metadata, &a.Metadata); err != nil {
			return nil, err
		}
	}
	return a, nil
}

func legacyArgs(args pgx.NamedArgs, prefix string, s models.Sealed) {
	if s.Legacy == nil {
		args[prefix+"Ciphertext"], args[prefix+"IV"], args[prefix+"Tag"] = nil, nil, nil
		return
	}
	args[prefix+"Ciphertext"], args[prefix+"IV"], args[prefix+"Tag"] = s.Legacy.Ciphertext, s.Legacy.IV, s.Legacy.Tag
}

func kmsArg(b []byte) any {
	if b == nil {
		return nil
	}
	return b
}

func writeArgs(a *models.IntegrationAuth) (pgx.NamedArgs, error) {
	var metadata any
	if a.Metadata != nil {
		raw, err := json.Marshal(a.Metadata)
		if err != nil {
			return nil, err
		}
		metadata = raw
	}
	args := pgx.NamedArgs{
		"id": a.ID, "projectId": a.ProjectID, "integration": a.Integration, "teamId": a.TeamID, "url": a.URL,
		"namespace": a.Namespace, "accountId": a.AccountID, "metadata": metadata, "algorithm": a.Algorithm,
		"keyEncoding": a.KeyEncoding, "accessExpiresAt": a.AccessExpiresAt,
		"encryptedAccess": kmsArg(a.Access.KMS), "encryptedAccessId": kmsArg(a.AccessID.KMS),
		"encryptedRefresh": kmsArg(a.Refresh.KMS), "encryptedRoleArn": kmsArg(a.AWSRoleARN.KMS),
	}
	legacyArgs(args, "access", a.Access)
	legacyArgs(args, "accessId", a.AccessID)
	legacyArgs(args, "refresh", a.Refresh)
	legacyArgs(args, "roleArn", a.AWSRoleARN)
	return args, nil
}

func collect(rows pgx.Rows) ([]models.IntegrationAuth, error) {
	list, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, err
	}
	out := make([]models.IntegrationAuth, 0, len(list))
	for _, r := range list {
		a, err := r.model()
		if err != nil {
			return nil, err
		}
		out = append(out, *a)
	}
	return out, nil
}

func one(rows pgx.Rows, err error) (*models.IntegrationAuth, error) {
	if err != nil {
		return nil, err
	}
	list, err := collect(rows)
	if err != nil || len(list) == 0 {
		return nil, err
	}
	return &list[0], nil
}

func (p *postgres) FindByID(ctx context.Context, id string) (*models.IntegrationAuth, error) {
	a, err := one(p.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM integration_auths WHERE id::text = @id`, pgx.NamedArgs{"id": id}))
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find integration auth").WithErrf("integrationauth.FindByID(id=%s): %w", id, err)
	}
	return a, nil
}

func (p *postgres) CountByProject(ctx context.Context, projectID string) (int, error) {
	var count int
	err := p.conn.Reader(pgtx.Primary).QueryRow(ctx,
		`SELECT COUNT(DISTINCT id) FROM integration_auths WHERE "projectId" = @projectId`,
		pgx.NamedArgs{"projectId": projectID}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count integration auths").WithErrf("integrationauth.CountByProject(project=%s): %w", projectID, err)
	}
	return count, nil
}

func (p *postgres) Create(ctx context.Context, a *models.IntegrationAuth) (*models.IntegrationAuth, error) {
	args, err := writeArgs(a)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to create integration auth").WithErrf("integrationauth.Create: %w", err)
	}
	args["createdAt"], args["updatedAt"] = nullableTime(a.CreatedAt), nullableTime(a.UpdatedAt)
	created, err := one(p.conn.Writer().Query(ctx, `
		INSERT INTO integration_auths (id, "projectId", integration, "teamId", url, namespace, "accountId", metadata,
			algorithm, "keyEncoding", "accessExpiresAt", "encryptedAccess", "accessCiphertext", "accessIV", "accessTag",
			"encryptedAccessId", "accessIdCiphertext", "accessIdIV", "accessIdTag",
			"encryptedRefresh", "refreshCiphertext", "refreshIV", "refreshTag",
			"encryptedAwsAssumeIamRoleArn", "awsAssumeIamRoleArnCipherText", "awsAssumeIamRoleArnIV", "awsAssumeIamRoleArnTag",
			"createdAt", "updatedAt")
		VALUES (COALESCE(NULLIF(@id, '')::uuid, gen_random_uuid()), @projectId, @integration, @teamId, @url, @namespace,
			@accountId, @metadata, @algorithm, @keyEncoding, @accessExpiresAt,
			@encryptedAccess, @accessCiphertext, @accessIV, @accessTag,
			@encryptedAccessId, @accessIdCiphertext, @accessIdIV, @accessIdTag,
			@encryptedRefresh, @refreshCiphertext, @refreshIV, @refreshTag,
			@encryptedRoleArn, @roleArnCiphertext, @roleArnIV, @roleArnTag,
			COALESCE(@createdAt, CURRENT_TIMESTAMP), COALESCE(@updatedAt, CURRENT_TIMESTAMP))
		RETURNING `+columns, args))
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to create integration auth").WithErrf("integrationauth.Create(project=%s): %w", a.ProjectID, err)
	}
	return created, nil
}

func nullableTime(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

func (p *postgres) Save(ctx context.Context, a *models.IntegrationAuth) (*models.IntegrationAuth, error) {
	args, err := writeArgs(a)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to update integration auth").WithErrf("integrationauth.Save: %w", err)
	}
	saved, err := one(p.conn.Writer().Query(ctx, `
		UPDATE integration_auths SET integration = @integration, "teamId" = @teamId, url = @url,
			namespace = @namespace, "accountId" = @accountId, metadata = @metadata, algorithm = @algorithm,
			"keyEncoding" = @keyEncoding, "accessExpiresAt" = @accessExpiresAt,
			"encryptedAccess" = @encryptedAccess, "accessCiphertext" = @accessCiphertext, "accessIV" = @accessIV, "accessTag" = @accessTag,
			"encryptedAccessId" = @encryptedAccessId, "accessIdCiphertext" = @accessIdCiphertext, "accessIdIV" = @accessIdIV, "accessIdTag" = @accessIdTag,
			"encryptedRefresh" = @encryptedRefresh, "refreshCiphertext" = @refreshCiphertext, "refreshIV" = @refreshIV, "refreshTag" = @refreshTag,
			"encryptedAwsAssumeIamRoleArn" = @encryptedRoleArn, "awsAssumeIamRoleArnCipherText" = @roleArnCiphertext,
			"awsAssumeIamRoleArnIV" = @roleArnIV, "awsAssumeIamRoleArnTag" = @roleArnTag
		WHERE id::text = @id
		RETURNING `+columns, args))
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to update integration auth").WithErrf("integrationauth.Save(id=%s): %w", a.ID, err)
	}
	return saved, nil
}

func (p *postgres) Delete(ctx context.Context, id string) (*models.IntegrationAuth, error) {
	// integrations reference the authorization with ON DELETE CASCADE.
	deleted, err := one(p.conn.Writer().Query(ctx,
		`DELETE FROM integration_auths WHERE id::text = @id RETURNING `+columns, pgx.NamedArgs{"id": id}))
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to delete integration auth").WithErrf("integrationauth.Delete(id=%s): %w", id, err)
	}
	return deleted, nil
}

func (p *postgres) DeleteByIntegration(ctx context.Context, projectID, integration string) ([]models.IntegrationAuth, error) {
	rows, err := p.conn.Writer().Query(ctx,
		`DELETE FROM integration_auths WHERE "projectId" = @projectId AND integration = @integration RETURNING `+columns,
		pgx.NamedArgs{"projectId": projectID, "integration": integration})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to delete integration auths").WithErrf("integrationauth.DeleteByIntegration(project=%s): %w", projectID, err)
	}
	list, err := collect(rows)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to delete integration auths").WithErrf("integrationauth.DeleteByIntegration(project=%s): %w", projectID, err)
	}
	return list, nil
}
