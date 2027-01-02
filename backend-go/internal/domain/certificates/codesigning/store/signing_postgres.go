package store

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// TODO(port): approvals. Ask that unit's policy store once signer approval policies go through it.
func (s *postgres) CountApprovalPolicySteps(ctx context.Context, policyID uuid.UUID) (int, error) {
	var n int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT COUNT(*) FROM approval_policy_steps WHERE "policyId" = @id`,
		pgx.NamedArgs{"id": policyID}).Scan(&n)
	if err != nil {
		return 0, dbErr("CountApprovalPolicySteps", err)
	}
	return n, nil
}

func (s *postgres) CreateOperation(ctx context.Context, op *models.Operation) error {
	err := s.conn.Writer().QueryRow(ctx, `
		INSERT INTO pki_signing_operations ("signerId", "projectId", status, "signingAlgorithm", "dataHash", "actorType",
			"actorId", "actorName", "approvalGrantId", "clientMetadata", "errorMessage")
		VALUES (@signerId, @projectId, @status, @signingAlgorithm, @dataHash, @actorType, @actorId, @actorName,
			@approvalGrantId, @clientMetadata, @errorMessage)
		RETURNING id, "createdAt"`, pgx.NamedArgs{
		"signerId": op.SignerID, "projectId": op.ProjectID, "status": string(op.Status), "signingAlgorithm": op.SigningAlgorithm,
		"dataHash": op.DataHash, "actorType": op.ActorType, "actorId": op.ActorID, "actorName": op.ActorName,
		"approvalGrantId": op.ApprovalGrantID, "clientMetadata": jsonOrNil(op.ClientMetadata), "errorMessage": op.ErrorMessage,
	}).Scan(&op.ID, &op.CreatedAt)
	if err != nil {
		return dbErr("CreateOperation", err)
	}
	return nil
}

func (s *postgres) MarkSigned(ctx context.Context, signerID uuid.UUID, at time.Time) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE pki_signers SET "lastSignedAt" = @at, "updatedAt" = NOW() WHERE id = @id`,
		pgx.NamedArgs{"id": signerID, "at": at})
	if err != nil {
		return dbErr("MarkSigned", err)
	}
	return nil
}

func jsonOrNil(raw []byte) any {
	if raw == nil {
		return nil
	}
	return string(raw)
}
