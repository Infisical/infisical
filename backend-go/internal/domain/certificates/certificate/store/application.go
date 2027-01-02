package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
)

// CountLiveInApplication counts the certificates IsLive would accept in an Application.
func (s *postgres) CountLiveInApplication(ctx context.Context, projectID string, applicationID uuid.UUID) (int, error) {
	var n int
	err := s.conn.Writer().QueryRow(ctx, `
		SELECT COUNT(id) FROM certificates
		WHERE "projectId" = @projectId AND "applicationId" = @applicationId AND status = 'active'
			AND "deletedAt" IS NULL AND "revokedAt" IS NULL AND "renewedByCertificateId" IS NULL AND "notAfter" > NOW()`,
		pgx.NamedArgs{"projectId": projectID, "applicationId": applicationID}).Scan(&n)
	if err != nil {
		return 0, dbErr("CountLiveInApplication", err)
	}
	return n, nil
}

func (s *postgres) AssignApplication(ctx context.Context, id, applicationID uuid.UUID) (*models.Certificate, error) {
	return s.findOne(ctx, s.conn.Writer(), `
		UPDATE certificates c SET "applicationId" = @applicationId, "updatedAt" = NOW() WHERE c.id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": id, "applicationId": applicationID})
}
