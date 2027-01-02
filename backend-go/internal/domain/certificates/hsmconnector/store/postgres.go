package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/certificates/hsmconnector/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	uniqueViolation     = "23505"
	foreignKeyViolation = "23503"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, name, description, "projectId", "gatewayId", "gatewayPoolId", "encryptedCredentials", "createdAt", "updatedAt"`

type row struct {
	ID                   uuid.UUID  `db:"id"`
	Name                 string     `db:"name"`
	Description          *string    `db:"description"`
	ProjectID            string     `db:"projectId"`
	GatewayID            *uuid.UUID `db:"gatewayId"`
	GatewayPoolID        *uuid.UUID `db:"gatewayPoolId"`
	EncryptedCredentials []byte     `db:"encryptedCredentials"`
	CreatedAt            time.Time  `db:"createdAt"`
	UpdatedAt            time.Time  `db:"updatedAt"`
}

func (r *row) model() *models.Connector {
	return models.Restore(models.Record{
		ID: r.ID, Name: r.Name, Description: r.Description, ProjectID: r.ProjectID, GatewayID: r.GatewayID,
		GatewayPoolID: r.GatewayPoolID, EncryptedCredentials: r.EncryptedCredentials,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query HSM connectors").WithErrf("%s: %w", op, err)
}

func hasCode(err error, code string) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == code
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Connector, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if hasCode(err, uniqueViolation) {
		return nil, ErrNameTaken
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return r.model(), nil
}

func (s *postgres) Create(ctx context.Context, connector *models.Connector) (*models.Connector, error) {
	rec := connector.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO hsm_connectors (id, name, description, "projectId", "gatewayId", "gatewayPoolId", "encryptedCredentials")
		VALUES (@id, @name, @description, @projectId, @gatewayId, @gatewayPoolId, @encryptedCredentials)
		RETURNING `+columns, pgx.NamedArgs{
		"id": rec.ID, "name": rec.Name, "description": rec.Description, "projectId": rec.ProjectID,
		"gatewayId": rec.GatewayID, "gatewayPoolId": rec.GatewayPoolID, "encryptedCredentials": rec.EncryptedCredentials,
	})
	return one(rows, err, "hsmconnector.Create")
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Connector, error) {
	// The TS DAL reads by id on the primary.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT `+columns+` FROM hsm_connectors WHERE id = @id`, pgx.NamedArgs{"id": id})
	return one(rows, err, "hsmconnector.FindByID")
}

func (s *postgres) ListByProject(ctx context.Context, projectID string) ([]*models.Connector, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM hsm_connectors WHERE "projectId" = @projectId ORDER BY "createdAt" DESC`,
		pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return nil, dbErr("hsmconnector.ListByProject", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, dbErr("hsmconnector.ListByProject", err)
	}
	connectors := make([]*models.Connector, len(found))
	for i := range found {
		connectors[i] = found[i].model()
	}
	return connectors, nil
}

func (s *postgres) Save(ctx context.Context, connector *models.Connector) (*models.Connector, error) {
	rec := connector.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE hsm_connectors
		SET name = @name, description = @description, "gatewayId" = @gatewayId, "gatewayPoolId" = @gatewayPoolId,
			"encryptedCredentials" = @encryptedCredentials
		WHERE id = @id
		RETURNING `+columns, pgx.NamedArgs{
		"id": rec.ID, "name": rec.Name, "description": rec.Description,
		"gatewayId": rec.GatewayID, "gatewayPoolId": rec.GatewayPoolID, "encryptedCredentials": rec.EncryptedCredentials,
	})
	return one(rows, err, "hsmconnector.Save")
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM hsm_connectors WHERE id = @id`, pgx.NamedArgs{"id": id})
	if hasCode(err, foreignKeyViolation) {
		return ErrInUse
	}
	if err != nil {
		return dbErr("hsmconnector.Delete", err)
	}
	return nil
}

// The two counts guard the delete, so they read where the delete writes.
func (s *postgres) count(ctx context.Context, op, query string, id uuid.UUID) (int, error) {
	var n int
	if err := s.conn.Writer().QueryRow(ctx, query, pgx.NamedArgs{"id": id}).Scan(&n); err != nil {
		return 0, dbErr(op, err)
	}
	return n, nil
}

func (s *postgres) CountCertificates(ctx context.Context, id uuid.UUID) (int, error) {
	return s.count(ctx, "hsmconnector.CountCertificates", `SELECT count(id) FROM certificates WHERE "hsmConnectorId" = @id`, id)
}

func (s *postgres) CountCertificateAuthorities(ctx context.Context, id uuid.UUID) (int, error) {
	return s.count(ctx, "hsmconnector.CountCertificateAuthorities",
		`SELECT count(id) FROM certificate_authority_secret WHERE "hsmConnectorId" = @id`, id)
}

func (s *postgres) DetachDeletedCertificates(ctx context.Context, id uuid.UUID) error {
	_, err := s.conn.Writer().Exec(ctx,
		`UPDATE certificates SET "hsmConnectorId" = NULL WHERE "hsmConnectorId" = @id AND "deletedAt" IS NOT NULL`,
		pgx.NamedArgs{"id": id})
	if err != nil {
		return dbErr("hsmconnector.DetachDeletedCertificates", err)
	}
	return nil
}

func (s *postgres) ListLinkedResources(ctx context.Context, id uuid.UUID, filter LinkedResourcesFilter) (*models.LinkedResources, error) {
	const op = "hsmconnector.ListLinkedResources"
	reader := s.conn.Reader(pgtx.Replica)
	linked := &models.LinkedResources{Certificates: []models.LinkedCertificate{}, CertificateAuthorities: []models.LinkedCertificateAuthority{}}

	rows, err := reader.Query(ctx, `
		SELECT id, "commonName", status, "notAfter", "hsmKeyLabel", "createdAt"
		FROM certificates
		WHERE "hsmConnectorId" = @id AND "deletedAt" IS NULL
		ORDER BY "createdAt" DESC
		LIMIT @limit OFFSET @offset`, pgx.NamedArgs{"id": id, "limit": filter.Limit, "offset": filter.Offset})
	if err != nil {
		return nil, dbErr(op, err)
	}
	if linked.Certificates, err = pgx.AppendRows(linked.Certificates, rows, pgx.RowToStructByPos[models.LinkedCertificate]); err != nil {
		return nil, dbErr(op, err)
	}
	if err := reader.QueryRow(ctx,
		`SELECT count(id) FROM certificates WHERE "hsmConnectorId" = @id AND "deletedAt" IS NULL`,
		pgx.NamedArgs{"id": id}).Scan(&linked.TotalCount); err != nil {
		return nil, dbErr(op, err)
	}
	if !filter.IncludeCertificateAuthorities {
		return linked, nil
	}

	rows, err = reader.Query(ctx, `
		SELECT ca.id, ca.name, ica."commonName", ca.status, ica.type, cas."externalKeyId", ca."createdAt"
		FROM certificate_authority_secret cas
		INNER JOIN certificate_authorities ca ON ca.id = cas."caId"
		INNER JOIN internal_certificate_authorities ica ON ica."caId" = cas."caId"
		WHERE cas."hsmConnectorId" = @id
		ORDER BY ca."createdAt" DESC`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr(op, err)
	}
	if linked.CertificateAuthorities, err = pgx.AppendRows(linked.CertificateAuthorities, rows, pgx.RowToStructByPos[models.LinkedCertificateAuthority]); err != nil {
		return nil, dbErr(op, err)
	}
	return linked, nil
}
