package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/agentvault/agentproxyca/models"
	"github.com/infisical/api/internal/platform/crypto/hashing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

// NewPostgres returns the Store backed by org_agent_proxy_config.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, "orgId", "rootCaKeyAlgorithm", "rootCaIssuedAt", "rootCaExpiration", "rootCaSerialNumber", "encryptedRootCaCertificate", "encryptedRootCaPrivateKey"`

type row struct {
	ID                         uuid.UUID `db:"id"`
	OrgID                      uuid.UUID `db:"orgId"`
	RootCaKeyAlgorithm         string    `db:"rootCaKeyAlgorithm"`
	RootCaIssuedAt             time.Time `db:"rootCaIssuedAt"`
	RootCaExpiration           time.Time `db:"rootCaExpiration"`
	RootCaSerialNumber         string    `db:"rootCaSerialNumber"`
	EncryptedRootCaCertificate []byte    `db:"encryptedRootCaCertificate"`
	EncryptedRootCaPrivateKey  []byte    `db:"encryptedRootCaPrivateKey"`
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Config, error) {
	if queryErr != nil {
		return nil, errutil.DatabaseErr("Failed to query agent proxy config").WithErrf("%s: %w", op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to query agent proxy config").WithErrf("%s: %w", op, err)
	}
	config := models.Config(r)
	return &config, nil
}

func (s *postgres) FindByOrg(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+columns+` FROM org_agent_proxy_config WHERE "orgId" = @orgId LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID})
	return one(rows, err, "agentproxyca.FindByOrg")
}

func (s *postgres) Create(ctx context.Context, c *models.Config) (*models.Config, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO org_agent_proxy_config ("orgId", "rootCaKeyAlgorithm", "rootCaIssuedAt", "rootCaExpiration", "rootCaSerialNumber", "encryptedRootCaCertificate", "encryptedRootCaPrivateKey")
		VALUES (@orgId, @alg, @issuedAt, @expiration, @serial, @certificate, @key)
		RETURNING `+columns, pgx.NamedArgs{
		"orgId": c.OrgID, "alg": c.RootCaKeyAlgorithm, "issuedAt": c.RootCaIssuedAt, "expiration": c.RootCaExpiration,
		"serial": c.RootCaSerialNumber, "certificate": c.EncryptedRootCaCertificate, "key": c.EncryptedRootCaPrivateKey,
	})
	return one(rows, err, "agentproxyca.Create")
}

func (s *postgres) LockOrgInit(ctx context.Context, orgID uuid.UUID) error {
	if err := s.conn.LockID(ctx, hashing.PgAdvisoryLockHashText("org-agent-proxy-config-init:"+orgID.String())); err != nil {
		return errutil.DatabaseErr("Failed to lock agent proxy config").WithErrf("agentproxyca.LockOrgInit: %w", err)
	}
	return nil
}
