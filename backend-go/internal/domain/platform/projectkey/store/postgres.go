package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/projectkey/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func (s *postgres) Create(ctx context.Context, key *models.Key) error {
	r := key.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO project_keys ("projectId", "receiverId", "senderId", "encryptedKey", nonce)
		VALUES (@project, @receiver::text::uuid, @sender, @encryptedKey, @nonce)`, pgx.NamedArgs{
		"project": r.ProjectID, "receiver": r.ReceiverID, "sender": r.SenderID,
		"encryptedKey": r.EncryptedKey, "nonce": r.Nonce,
	})
	if err != nil {
		return errutil.DatabaseErr("Failed to create project key").WithName("Create").WithErr(err)
	}
	return nil
}

func (s *postgres) FindLatest(ctx context.Context, projectID string, receiverID uuid.UUID) (*models.Key, error) {
	var r models.Record
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT k.id, k."projectId", k."receiverId"::text, k."senderId", k."encryptedKey", k.nonce,
		       k."createdAt", k."updatedAt", COALESCE(enc."publicKey", '')
		FROM project_keys k
		JOIN users u ON u.id = k."senderId"
		LEFT JOIN user_encryption_keys enc ON enc."userId" = u.id
		WHERE k."projectId" = @project AND k."receiverId" = @receiver
		ORDER BY k."createdAt" DESC NULLS LAST
		LIMIT 1`, pgx.NamedArgs{"project": projectID, "receiver": receiverID}).Scan(
		&r.ID, &r.ProjectID, &r.ReceiverID, &r.SenderID, &r.EncryptedKey, &r.Nonce, &r.CreatedAt, &r.UpdatedAt, &r.SenderPublicKey)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // no key for this receiver
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find latest project key").WithName("Find latest project key").WithErr(err)
	}
	return models.Restore(&r), nil
}

func (s *postgres) DeleteForReceiversInOrgs(ctx context.Context, receiverIDs, orgIDs []uuid.UUID) error {
	if len(receiverIDs) == 0 || len(orgIDs) == 0 {
		return nil
	}
	_, err := s.conn.Writer().Exec(ctx, `
		DELETE FROM project_keys
		WHERE "receiverId" = ANY(@receivers::uuid[])
		  AND "projectId" IN (SELECT id FROM projects WHERE "orgId" = ANY(@orgs::uuid[]))`,
		pgx.NamedArgs{"receivers": receiverIDs, "orgs": orgIDs})
	if err != nil {
		return errutil.DatabaseErr("Failed to delete project keys").WithName("Delete project keys for receivers in orgs").WithErr(err)
	}
	return nil
}
