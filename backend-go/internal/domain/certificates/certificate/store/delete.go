package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
)

// LockSerialNumber takes the transaction-scoped lock import, delete and revocation serialize on, keyed by the
// serial number's minimal spelling so every stored spelling of one serial shares the lock.
func (s *postgres) LockSerialNumber(ctx context.Context, serialNumber string) error {
	_, err := s.conn.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext(@key))`,
		pgx.NamedArgs{"key": models.SerialNumberLockKey(serialNumber)})
	if err != nil {
		return dbErr("LockSerialNumber", err)
	}
	return nil
}

func (s *postgres) FindByIDForUpdate(ctx context.Context, id uuid.UUID) (*models.Certificate, error) {
	return s.findOne(ctx, s.conn.Writer(), `SELECT `+columns+` FROM certificates c WHERE c.id = @id FOR UPDATE`, pgx.NamedArgs{"id": id})
}

// IsUsedBySigner reads the code signing signers' table in the delete's transaction, as the TS delete does
// under the serial number lock.
func (s *postgres) IsUsedBySigner(ctx context.Context, certID uuid.UUID) (bool, error) {
	var used bool
	err := s.conn.Writer().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pki_signers WHERE "certificateId" = @id)`,
		pgx.NamedArgs{"id": certID}).Scan(&used)
	if err != nil {
		return false, dbErr("IsUsedBySigner", err)
	}
	return used, nil
}

// SoftDelete stamps the deletion on a live certificate and, as the TS softDeleteCertificates does in the same
// transaction, removes its body, private key, the key copy on its requests and its PKI collection items.
// It returns nil when the certificate is missing or already deleted, and the PKI syncs that hold it.
func (s *postgres) SoftDelete(ctx context.Context, id uuid.UUID, change models.Change) (*models.Certificate, []uuid.UUID, error) {
	deleted, err := s.findOne(ctx, s.conn.Writer(), `
		UPDATE certificates c SET "deletedAt" = NOW(), "deletedByActorType" = @actorType, "deletedByActorId" = @actorId,
			"deletedByActorName" = @actorName, "deletedVia" = @via, "updatedAt" = NOW()
		WHERE c.id = @id AND c."deletedAt" IS NULL
		RETURNING `+columns,
		pgx.NamedArgs{"id": id, "actorType": change.ActorType, "actorId": change.ActorID, "actorName": change.ActorName, "via": string(change.Via)})
	if err != nil || deleted == nil {
		return nil, nil, err
	}
	args := pgx.NamedArgs{"id": id}
	for _, q := range []string{
		`DELETE FROM certificate_bodies WHERE "certId" = @id`,
		`DELETE FROM certificate_secrets WHERE "certId" = @id`,
		`UPDATE certificate_requests SET "encryptedPrivateKey" = NULL WHERE "certificateId" = @id`,
		`DELETE FROM pki_collection_items WHERE "certId" = @id`,
	} {
		if _, err := s.conn.Writer().Exec(ctx, q, args); err != nil {
			return nil, nil, dbErr("SoftDelete", err)
		}
	}
	rows, err := s.conn.Writer().Query(ctx, `SELECT DISTINCT "pkiSyncId" FROM certificate_syncs WHERE "certificateId" = @id`, args)
	if err != nil {
		return nil, nil, dbErr("SoftDelete", err)
	}
	syncIDs, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, nil, dbErr("SoftDelete", err)
	}
	return deleted, syncIDs, nil
}
