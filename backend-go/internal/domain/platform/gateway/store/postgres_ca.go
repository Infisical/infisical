package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func caErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query gateway certificate authorities").WithErrf("gatewayca.%s: %w", op, err)
}

// OrgGatewayCAs persists org_gateway_config_v2.
type OrgGatewayCAs interface {
	FindByOrg(ctx context.Context, orgID string, from pgtx.ReadFrom) (*models.OrgGatewayCA, error)
	// Insert is called under the org's CA init lock after re-reading: there is one row per org.
	Insert(ctx context.Context, ca *models.OrgGatewayCA) error
}

type postgresOrgGatewayCAs struct{ conn pgtx.Conn }

// NewPostgresOrgGatewayCAs returns the OrgGatewayCAs store backed by org_gateway_config_v2.
func NewPostgresOrgGatewayCAs(conn pgtx.Conn) OrgGatewayCAs {
	return &postgresOrgGatewayCAs{conn: conn}
}

func (s *postgresOrgGatewayCAs) FindByOrg(ctx context.Context, orgID string, from pgtx.ReadFrom) (*models.OrgGatewayCA, error) {
	if !isUUID(orgID) {
		return nil, nil //nolint:nilnil // see package doc
	}
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT id::text AS id, "orgId"::text AS "orgId", "encryptedRootGatewayCaPrivateKey", "encryptedRootGatewayCaCertificate", "encryptedGatewayServerCaPrivateKey", "encryptedGatewayServerCaCertificate", "encryptedGatewayServerCaCertificateChain", "encryptedGatewayClientCaPrivateKey", "encryptedGatewayClientCaCertificate", "encryptedGatewayClientCaCertificateChain", "createdAt", "updatedAt"
		FROM org_gateway_config_v2 WHERE "orgId" = @orgId LIMIT 1`, pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, caErr("OrgGatewayCA.FindByOrg", err)
	}
	ca, err := pgx.CollectExactlyOneRow(rows, pgx.RowToAddrOfStructByName[models.OrgGatewayCA])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // see package doc
	}
	if err != nil {
		return nil, caErr("OrgGatewayCA.FindByOrg", err)
	}
	return ca, nil
}

func (s *postgresOrgGatewayCAs) Insert(ctx context.Context, ca *models.OrgGatewayCA) error {
	_, err := s.conn.Writer().Exec(ctx, `INSERT INTO org_gateway_config_v2 (id, "orgId", "encryptedRootGatewayCaPrivateKey", "encryptedRootGatewayCaCertificate", "encryptedGatewayServerCaPrivateKey", "encryptedGatewayServerCaCertificate", "encryptedGatewayServerCaCertificateChain", "encryptedGatewayClientCaPrivateKey", "encryptedGatewayClientCaCertificate", "encryptedGatewayClientCaCertificateChain", "createdAt", "updatedAt")
		VALUES (@id, @orgId, @encryptedRootGatewayCaPrivateKey, @encryptedRootGatewayCaCertificate, @encryptedGatewayServerCaPrivateKey, @encryptedGatewayServerCaCertificate, @encryptedGatewayServerCaCertificateChain, @encryptedGatewayClientCaPrivateKey, @encryptedGatewayClientCaCertificate, @encryptedGatewayClientCaCertificateChain, @createdAt, @updatedAt)`, pgx.NamedArgs{"id": ca.ID, "orgId": ca.OrgID, "encryptedRootGatewayCaPrivateKey": ca.EncryptedRootGatewayCAPrivateKey, "encryptedRootGatewayCaCertificate": ca.EncryptedRootGatewayCACertificate, "encryptedGatewayServerCaPrivateKey": ca.EncryptedGatewayServerCAPrivateKey, "encryptedGatewayServerCaCertificate": ca.EncryptedGatewayServerCACertificate, "encryptedGatewayServerCaCertificateChain": ca.EncryptedGatewayServerCACertificateChain, "encryptedGatewayClientCaPrivateKey": ca.EncryptedGatewayClientCAPrivateKey, "encryptedGatewayClientCaCertificate": ca.EncryptedGatewayClientCACertificate, "encryptedGatewayClientCaCertificateChain": ca.EncryptedGatewayClientCACertificateChain, "createdAt": ca.CreatedAt, "updatedAt": ca.UpdatedAt})
	if err != nil {
		return caErr("OrgGatewayCA.Insert", err)
	}
	return nil
}

// OrgRelayCAs persists org_relay_config.
type OrgRelayCAs interface {
	FindByOrg(ctx context.Context, orgID string, from pgtx.ReadFrom) (*models.OrgRelayCA, error)
	// Insert is called under the org's CA init lock after re-reading: there is one row per org.
	Insert(ctx context.Context, ca *models.OrgRelayCA) error
}

type postgresOrgRelayCAs struct{ conn pgtx.Conn }

// NewPostgresOrgRelayCAs returns the OrgRelayCAs store backed by org_relay_config.
func NewPostgresOrgRelayCAs(conn pgtx.Conn) OrgRelayCAs { return &postgresOrgRelayCAs{conn: conn} }

func (s *postgresOrgRelayCAs) FindByOrg(ctx context.Context, orgID string, from pgtx.ReadFrom) (*models.OrgRelayCA, error) {
	if !isUUID(orgID) {
		return nil, nil //nolint:nilnil // see package doc
	}
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT id::text AS id, "orgId"::text AS "orgId", "encryptedRelayPkiClientCaPrivateKey", "encryptedRelayPkiClientCaCertificate", "encryptedRelayPkiClientCaCertificateChain", "encryptedRelayPkiServerCaPrivateKey", "encryptedRelayPkiServerCaCertificate", "encryptedRelayPkiServerCaCertificateChain", "encryptedRelaySshClientCaPrivateKey", "encryptedRelaySshClientCaPublicKey", "encryptedRelaySshServerCaPrivateKey", "encryptedRelaySshServerCaPublicKey", "createdAt", "updatedAt"
		FROM org_relay_config WHERE "orgId" = @orgId LIMIT 1`, pgx.NamedArgs{"orgId": orgID})
	if err != nil {
		return nil, caErr("OrgRelayCA.FindByOrg", err)
	}
	ca, err := pgx.CollectExactlyOneRow(rows, pgx.RowToAddrOfStructByName[models.OrgRelayCA])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // see package doc
	}
	if err != nil {
		return nil, caErr("OrgRelayCA.FindByOrg", err)
	}
	return ca, nil
}

func (s *postgresOrgRelayCAs) Insert(ctx context.Context, ca *models.OrgRelayCA) error {
	_, err := s.conn.Writer().Exec(ctx, `INSERT INTO org_relay_config (id, "orgId", "encryptedRelayPkiClientCaPrivateKey", "encryptedRelayPkiClientCaCertificate", "encryptedRelayPkiClientCaCertificateChain", "encryptedRelayPkiServerCaPrivateKey", "encryptedRelayPkiServerCaCertificate", "encryptedRelayPkiServerCaCertificateChain", "encryptedRelaySshClientCaPrivateKey", "encryptedRelaySshClientCaPublicKey", "encryptedRelaySshServerCaPrivateKey", "encryptedRelaySshServerCaPublicKey", "createdAt", "updatedAt")
		VALUES (@id, @orgId, @encryptedRelayPkiClientCaPrivateKey, @encryptedRelayPkiClientCaCertificate, @encryptedRelayPkiClientCaCertificateChain, @encryptedRelayPkiServerCaPrivateKey, @encryptedRelayPkiServerCaCertificate, @encryptedRelayPkiServerCaCertificateChain, @encryptedRelaySshClientCaPrivateKey, @encryptedRelaySshClientCaPublicKey, @encryptedRelaySshServerCaPrivateKey, @encryptedRelaySshServerCaPublicKey, @createdAt, @updatedAt)`, pgx.NamedArgs{"id": ca.ID, "orgId": ca.OrgID, "encryptedRelayPkiClientCaPrivateKey": ca.EncryptedRelayPKIClientCAPrivateKey, "encryptedRelayPkiClientCaCertificate": ca.EncryptedRelayPKIClientCACertificate, "encryptedRelayPkiClientCaCertificateChain": ca.EncryptedRelayPKIClientCACertificateChain, "encryptedRelayPkiServerCaPrivateKey": ca.EncryptedRelayPKIServerCAPrivateKey, "encryptedRelayPkiServerCaCertificate": ca.EncryptedRelayPKIServerCACertificate, "encryptedRelayPkiServerCaCertificateChain": ca.EncryptedRelayPKIServerCACertificateChain, "encryptedRelaySshClientCaPrivateKey": ca.EncryptedRelaySSHClientCAPrivateKey, "encryptedRelaySshClientCaPublicKey": ca.EncryptedRelaySSHClientCAPublicKey, "encryptedRelaySshServerCaPrivateKey": ca.EncryptedRelaySSHServerCAPrivateKey, "encryptedRelaySshServerCaPublicKey": ca.EncryptedRelaySSHServerCAPublicKey, "createdAt": ca.CreatedAt, "updatedAt": ca.UpdatedAt})
	if err != nil {
		return caErr("OrgRelayCA.Insert", err)
	}
	return nil
}

// InstanceRelayCAs persists instance_relay_config.
type InstanceRelayCAs interface {
	Find(ctx context.Context, from pgtx.ReadFrom) (*models.InstanceRelayCA, error)
	// Insert is called under the instance relay CA init lock after re-reading: there is one row.
	Insert(ctx context.Context, ca *models.InstanceRelayCA) error
}

type postgresInstanceRelayCAs struct{ conn pgtx.Conn }

// NewPostgresInstanceRelayCAs returns the InstanceRelayCAs store backed by instance_relay_config.
func NewPostgresInstanceRelayCAs(conn pgtx.Conn) InstanceRelayCAs {
	return &postgresInstanceRelayCAs{conn: conn}
}

func (s *postgresInstanceRelayCAs) Find(ctx context.Context, from pgtx.ReadFrom) (*models.InstanceRelayCA, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT id::text AS id, "encryptedRootRelayPkiCaPrivateKey", "encryptedRootRelayPkiCaCertificate", "encryptedInstanceRelayPkiCaPrivateKey", "encryptedInstanceRelayPkiCaCertificate", "encryptedInstanceRelayPkiCaCertificateChain", "encryptedInstanceRelayPkiClientCaPrivateKey", "encryptedInstanceRelayPkiClientCaCertificate", "encryptedInstanceRelayPkiClientCaCertificateChain", "encryptedInstanceRelayPkiServerCaPrivateKey", "encryptedInstanceRelayPkiServerCaCertificate", "encryptedInstanceRelayPkiServerCaCertificateChain", "encryptedOrgRelayPkiCaPrivateKey", "encryptedOrgRelayPkiCaCertificate", "encryptedOrgRelayPkiCaCertificateChain", "encryptedInstanceRelaySshClientCaPrivateKey", "encryptedInstanceRelaySshClientCaPublicKey", "encryptedInstanceRelaySshServerCaPrivateKey", "encryptedInstanceRelaySshServerCaPublicKey", "createdAt", "updatedAt"
		FROM instance_relay_config WHERE id = @id LIMIT 1`, pgx.NamedArgs{"id": models.InstanceRelayCAID})
	if err != nil {
		return nil, caErr("InstanceRelayCA.Find", err)
	}
	ca, err := pgx.CollectExactlyOneRow(rows, pgx.RowToAddrOfStructByName[models.InstanceRelayCA])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // see package doc
	}
	if err != nil {
		return nil, caErr("InstanceRelayCA.Find", err)
	}
	return ca, nil
}

func (s *postgresInstanceRelayCAs) Insert(ctx context.Context, ca *models.InstanceRelayCA) error {
	_, err := s.conn.Writer().Exec(ctx, `INSERT INTO instance_relay_config (id, "encryptedRootRelayPkiCaPrivateKey", "encryptedRootRelayPkiCaCertificate", "encryptedInstanceRelayPkiCaPrivateKey", "encryptedInstanceRelayPkiCaCertificate", "encryptedInstanceRelayPkiCaCertificateChain", "encryptedInstanceRelayPkiClientCaPrivateKey", "encryptedInstanceRelayPkiClientCaCertificate", "encryptedInstanceRelayPkiClientCaCertificateChain", "encryptedInstanceRelayPkiServerCaPrivateKey", "encryptedInstanceRelayPkiServerCaCertificate", "encryptedInstanceRelayPkiServerCaCertificateChain", "encryptedOrgRelayPkiCaPrivateKey", "encryptedOrgRelayPkiCaCertificate", "encryptedOrgRelayPkiCaCertificateChain", "encryptedInstanceRelaySshClientCaPrivateKey", "encryptedInstanceRelaySshClientCaPublicKey", "encryptedInstanceRelaySshServerCaPrivateKey", "encryptedInstanceRelaySshServerCaPublicKey", "createdAt", "updatedAt")
		VALUES (@id, @encryptedRootRelayPkiCaPrivateKey, @encryptedRootRelayPkiCaCertificate, @encryptedInstanceRelayPkiCaPrivateKey, @encryptedInstanceRelayPkiCaCertificate, @encryptedInstanceRelayPkiCaCertificateChain, @encryptedInstanceRelayPkiClientCaPrivateKey, @encryptedInstanceRelayPkiClientCaCertificate, @encryptedInstanceRelayPkiClientCaCertificateChain, @encryptedInstanceRelayPkiServerCaPrivateKey, @encryptedInstanceRelayPkiServerCaCertificate, @encryptedInstanceRelayPkiServerCaCertificateChain, @encryptedOrgRelayPkiCaPrivateKey, @encryptedOrgRelayPkiCaCertificate, @encryptedOrgRelayPkiCaCertificateChain, @encryptedInstanceRelaySshClientCaPrivateKey, @encryptedInstanceRelaySshClientCaPublicKey, @encryptedInstanceRelaySshServerCaPrivateKey, @encryptedInstanceRelaySshServerCaPublicKey, @createdAt, @updatedAt)`, pgx.NamedArgs{"id": ca.ID, "encryptedRootRelayPkiCaPrivateKey": ca.EncryptedRootRelayPKICAPrivateKey, "encryptedRootRelayPkiCaCertificate": ca.EncryptedRootRelayPKICACertificate, "encryptedInstanceRelayPkiCaPrivateKey": ca.EncryptedInstanceRelayPKICAPrivateKey, "encryptedInstanceRelayPkiCaCertificate": ca.EncryptedInstanceRelayPKICACertificate, "encryptedInstanceRelayPkiCaCertificateChain": ca.EncryptedInstanceRelayPKICACertificateChain, "encryptedInstanceRelayPkiClientCaPrivateKey": ca.EncryptedInstanceRelayPKIClientCAPrivateKey, "encryptedInstanceRelayPkiClientCaCertificate": ca.EncryptedInstanceRelayPKIClientCACertificate, "encryptedInstanceRelayPkiClientCaCertificateChain": ca.EncryptedInstanceRelayPKIClientCACertificateChain, "encryptedInstanceRelayPkiServerCaPrivateKey": ca.EncryptedInstanceRelayPKIServerCAPrivateKey, "encryptedInstanceRelayPkiServerCaCertificate": ca.EncryptedInstanceRelayPKIServerCACertificate, "encryptedInstanceRelayPkiServerCaCertificateChain": ca.EncryptedInstanceRelayPKIServerCACertificateChain, "encryptedOrgRelayPkiCaPrivateKey": ca.EncryptedOrgRelayPKICAPrivateKey, "encryptedOrgRelayPkiCaCertificate": ca.EncryptedOrgRelayPKICACertificate, "encryptedOrgRelayPkiCaCertificateChain": ca.EncryptedOrgRelayPKICACertificateChain, "encryptedInstanceRelaySshClientCaPrivateKey": ca.EncryptedInstanceRelaySSHClientCAPrivateKey, "encryptedInstanceRelaySshClientCaPublicKey": ca.EncryptedInstanceRelaySSHClientCAPublicKey, "encryptedInstanceRelaySshServerCaPrivateKey": ca.EncryptedInstanceRelaySSHServerCAPrivateKey, "encryptedInstanceRelaySshServerCaPublicKey": ca.EncryptedInstanceRelaySSHServerCAPublicKey, "createdAt": ca.CreatedAt, "updatedAt": ca.UpdatedAt})
	if err != nil {
		return caErr("InstanceRelayCA.Insert", err)
	}
	return nil
}
