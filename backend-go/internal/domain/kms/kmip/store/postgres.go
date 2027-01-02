package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/kms/kmip/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the kmip_* tables.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query KMIP").WithErrf("kmip.%s: %w", op, err)
}

const clientColumns = `c.id, c.name, c.permissions, c.description, c."projectId"`

type clientRow struct {
	ID          uuid.UUID `db:"id"`
	Name        string    `db:"name"`
	Permissions []string  `db:"permissions"`
	Description *string   `db:"description"`
	ProjectID   string    `db:"projectId"`
}

func (r *clientRow) model() *models.Client {
	var permissions []models.Permission
	if r.Permissions != nil {
		permissions = make([]models.Permission, len(r.Permissions))
		for i, p := range r.Permissions {
			permissions[i] = models.Permission(p)
		}
	}
	return &models.Client{ID: r.ID, Name: r.Name, Description: r.Description, Permissions: permissions, ProjectID: r.ProjectID}
}

func permissionStrings(permissions []models.Permission) []string {
	out := make([]string, len(permissions))
	for i, p := range permissions {
		out[i] = string(p)
	}
	return out
}

func oneRow[R any](rows pgx.Rows, queryErr error, op string) (*R, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[R])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return &r, nil
}

func (s *postgres) oneClient(rows pgx.Rows, queryErr error, op string) (*models.Client, error) {
	r, err := oneRow[clientRow](rows, queryErr, op)
	if r == nil || err != nil {
		return nil, err
	}
	return r.model(), nil
}

func (s *postgres) CreateClient(ctx context.Context, client *models.Client) (*models.Client, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO kmip_clients AS c (name, permissions, description, "projectId")
		VALUES (@name, @permissions, @description, @projectId)
		RETURNING `+clientColumns, pgx.NamedArgs{
		"name": client.Name, "permissions": permissionStrings(client.Permissions),
		"description": client.Description, "projectId": client.ProjectID,
	})
	return s.oneClient(rows, err, "CreateClient")
}

// FindClient reads the primary: every caller goes on to change or authorize against the row.
func (s *postgres) FindClient(ctx context.Context, id uuid.UUID) (*models.Client, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT `+clientColumns+` FROM kmip_clients c WHERE c.id = @id`, pgx.NamedArgs{"id": id})
	return s.oneClient(rows, err, "FindClient")
}

func (s *postgres) FindClientInProject(ctx context.Context, projectID string, id uuid.UUID) (*models.ClientInOrg, error) {
	type row struct {
		clientRow
		OrgID uuid.UUID `db:"orgId"`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT `+clientColumns+`, o.id AS "orgId"
		FROM kmip_clients c
		JOIN projects p ON p.id = c."projectId"
		JOIN organizations o ON o.id = p."orgId"
		WHERE c."projectId" = @projectId AND c.id = @id
		LIMIT 1`, pgx.NamedArgs{"projectId": projectID, "id": id})
	r, err := oneRow[row](rows, err, "FindClientInProject")
	if r == nil || err != nil {
		return nil, err
	}
	return &models.ClientInOrg{Client: *r.model(), OrgID: r.OrgID}, nil
}

var likeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

func (s *postgres) ListClients(ctx context.Context, query models.ClientListQuery) ([]*models.Client, int, error) {
	args := pgx.NamedArgs{"projectId": query.ProjectID}
	where := `c."projectId" = @projectId`
	if query.Search != "" {
		where += ` AND c.name ILIKE @search`
		args["search"] = "%" + likeEscaper.Replace(query.Search) + "%"
	}
	direction := "ASC"
	if query.Descending {
		direction = "DESC"
	}
	sql := `SELECT ` + clientColumns + `, count(*) OVER() AS "totalCount" FROM kmip_clients c WHERE ` + where + ` ORDER BY c.name ` + direction
	if query.Limit > 0 {
		sql += ` LIMIT @limit OFFSET @offset`
		args["limit"], args["offset"] = query.Limit, query.Offset
	}
	type row struct {
		clientRow
		TotalCount int `db:"totalCount"`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args)
	if err != nil {
		return nil, 0, dbErr("ListClients", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, 0, dbErr("ListClients", err)
	}
	clients := make([]*models.Client, len(found))
	for i := range found {
		clients[i] = found[i].model()
	}
	if len(found) > 0 {
		return clients, found[0].TotalCount, nil
	}
	// The window count rides on the page's rows, so a page past the last client has nothing to read it from.
	total := 0
	if query.Offset > 0 {
		if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(c.id) FROM kmip_clients c WHERE `+where, args).Scan(&total); err != nil {
			return nil, 0, dbErr("ListClients", err)
		}
	}
	return clients, total, nil
}

func (s *postgres) UpdateClient(ctx context.Context, id uuid.UUID, changes ClientChanges) (*models.Client, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE kmip_clients AS c
		SET name = @name, permissions = @permissions, description = COALESCE(@description, c.description)
		WHERE c.id = @id
		RETURNING `+clientColumns, pgx.NamedArgs{
		"id": id, "name": changes.Name, "permissions": permissionStrings(changes.Permissions), "description": changes.Description,
	})
	return s.oneClient(rows, err, "UpdateClient")
}

func (s *postgres) DeleteClient(ctx context.Context, id uuid.UUID) (*models.Client, error) {
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM kmip_clients AS c WHERE c.id = @id RETURNING `+clientColumns, pgx.NamedArgs{"id": id})
	return s.oneClient(rows, err, "DeleteClient")
}

func (s *postgres) CreateClientCertificate(ctx context.Context, certificate *models.ClientCertificate) error {
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO kmip_client_certificates ("kmipClientId", "serialNumber", "keyAlgorithm", "issuedAt", expiration)
		VALUES (@clientId, @serialNumber, @keyAlgorithm, @issuedAt, @expiration)`, pgx.NamedArgs{
		"clientId": certificate.ClientID, "serialNumber": certificate.SerialNumber, "keyAlgorithm": string(certificate.KeyAlgorithm),
		"issuedAt": certificate.IssuedAt, "expiration": certificate.Expiration,
	})
	if err != nil {
		return dbErr("CreateClientCertificate", err)
	}
	return nil
}

func (s *postgres) FindClientCertificateBySerials(ctx context.Context, serialNumbers []string) (*models.ClientCertificate, error) {
	type row struct {
		ID           uuid.UUID `db:"id"`
		ClientID     uuid.UUID `db:"kmipClientId"`
		SerialNumber string    `db:"serialNumber"`
		KeyAlgorithm string    `db:"keyAlgorithm"`
		IssuedAt     time.Time `db:"issuedAt"`
		Expiration   time.Time `db:"expiration"`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT id, "kmipClientId", "serialNumber", "keyAlgorithm", "issuedAt", expiration
		FROM kmip_client_certificates WHERE "serialNumber" = ANY(@serials) LIMIT 1`, pgx.NamedArgs{"serials": serialNumbers})
	r, err := oneRow[row](rows, err, "FindClientCertificateBySerials")
	if r == nil || err != nil {
		return nil, err
	}
	return &models.ClientCertificate{
		ID: r.ID, ClientID: r.ClientID, SerialNumber: r.SerialNumber, KeyAlgorithm: models.KeyAlgorithm(r.KeyAlgorithm),
		IssuedAt: r.IssuedAt, Expiration: r.Expiration,
	}, nil
}

func (s *postgres) LockOrgInit(ctx context.Context, orgID uuid.UUID) error {
	return s.conn.LockID(ctx, keystore.PgLockOrgKmipInit(orgID.String()))
}

const orgConfigColumns = `id, "orgId", "caKeyAlgorithm",
	"rootCaIssuedAt", "rootCaExpiration", "rootCaSerialNumber", "encryptedRootCaCertificate", "encryptedRootCaPrivateKey",
	"serverIntermediateCaIssuedAt", "serverIntermediateCaExpiration", "serverIntermediateCaSerialNumber",
	"encryptedServerIntermediateCaCertificate", "encryptedServerIntermediateCaChain", "encryptedServerIntermediateCaPrivateKey",
	"clientIntermediateCaIssuedAt", "clientIntermediateCaExpiration", "clientIntermediateCaSerialNumber",
	"encryptedClientIntermediateCaCertificate", "encryptedClientIntermediateCaChain", "encryptedClientIntermediateCaPrivateKey"`

type orgConfigRow struct {
	ID             uuid.UUID `db:"id"`
	OrgID          uuid.UUID `db:"orgId"`
	CAKeyAlgorithm string    `db:"caKeyAlgorithm"`

	RootIssuedAt    time.Time `db:"rootCaIssuedAt"`
	RootExpiration  time.Time `db:"rootCaExpiration"`
	RootSerial      string    `db:"rootCaSerialNumber"`
	RootCertificate []byte    `db:"encryptedRootCaCertificate"`
	RootPrivateKey  []byte    `db:"encryptedRootCaPrivateKey"`

	ServerIssuedAt    time.Time `db:"serverIntermediateCaIssuedAt"`
	ServerExpiration  time.Time `db:"serverIntermediateCaExpiration"`
	ServerSerial      *string   `db:"serverIntermediateCaSerialNumber"`
	ServerCertificate []byte    `db:"encryptedServerIntermediateCaCertificate"`
	ServerChain       []byte    `db:"encryptedServerIntermediateCaChain"`
	ServerPrivateKey  []byte    `db:"encryptedServerIntermediateCaPrivateKey"`

	ClientIssuedAt    time.Time `db:"clientIntermediateCaIssuedAt"`
	ClientExpiration  time.Time `db:"clientIntermediateCaExpiration"`
	ClientSerial      string    `db:"clientIntermediateCaSerialNumber"`
	ClientCertificate []byte    `db:"encryptedClientIntermediateCaCertificate"`
	ClientChain       []byte    `db:"encryptedClientIntermediateCaChain"`
	ClientPrivateKey  []byte    `db:"encryptedClientIntermediateCaPrivateKey"`
}

func (r *orgConfigRow) model() *models.OrgConfig {
	serverSerial := ""
	if r.ServerSerial != nil {
		serverSerial = *r.ServerSerial
	}
	return &models.OrgConfig{
		ID: r.ID, OrgID: r.OrgID, CAKeyAlgorithm: models.KeyAlgorithm(r.CAKeyAlgorithm),
		RootCAIssuedAt: r.RootIssuedAt, RootCAExpiration: r.RootExpiration, RootCASerialNumber: r.RootSerial,
		EncryptedRootCACertificate: r.RootCertificate, EncryptedRootCAPrivateKey: r.RootPrivateKey,
		ServerCAIssuedAt: r.ServerIssuedAt, ServerCAExpiration: r.ServerExpiration, ServerCASerialNumber: serverSerial,
		EncryptedServerCACertificate: r.ServerCertificate, EncryptedServerCAChain: r.ServerChain, EncryptedServerCAPrivateKey: r.ServerPrivateKey,
		ClientCAIssuedAt: r.ClientIssuedAt, ClientCAExpiration: r.ClientExpiration, ClientCASerialNumber: r.ClientSerial,
		EncryptedClientCACertificate: r.ClientCertificate, EncryptedClientCAChain: r.ClientChain, EncryptedClientCAPrivateKey: r.ClientPrivateKey,
	}
}

// FindOrgConfig reads the primary: it decides whether the certificate authorities still need creating.
func (s *postgres) FindOrgConfig(ctx context.Context, orgID uuid.UUID) (*models.OrgConfig, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `SELECT `+orgConfigColumns+` FROM kmip_org_configs WHERE "orgId" = @orgId LIMIT 1`, pgx.NamedArgs{"orgId": orgID})
	r, err := oneRow[orgConfigRow](rows, err, "FindOrgConfig")
	if r == nil || err != nil {
		return nil, err
	}
	return r.model(), nil
}

func (s *postgres) CreateOrgConfig(ctx context.Context, c *models.OrgConfig) (*models.OrgConfig, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO kmip_org_configs ("orgId", "caKeyAlgorithm",
			"rootCaIssuedAt", "rootCaExpiration", "rootCaSerialNumber", "encryptedRootCaCertificate", "encryptedRootCaPrivateKey",
			"serverIntermediateCaIssuedAt", "serverIntermediateCaExpiration", "serverIntermediateCaSerialNumber",
			"encryptedServerIntermediateCaCertificate", "encryptedServerIntermediateCaChain", "encryptedServerIntermediateCaPrivateKey",
			"clientIntermediateCaIssuedAt", "clientIntermediateCaExpiration", "clientIntermediateCaSerialNumber",
			"encryptedClientIntermediateCaCertificate", "encryptedClientIntermediateCaChain", "encryptedClientIntermediateCaPrivateKey")
		VALUES (@orgId, @alg, @rootIssued, @rootExp, @rootSerial, @rootCert, @rootKey,
			@serverIssued, @serverExp, @serverSerial, @serverCert, @serverChain, @serverKey,
			@clientIssued, @clientExp, @clientSerial, @clientCert, @clientChain, @clientKey)
		RETURNING `+orgConfigColumns, pgx.NamedArgs{
		"orgId": c.OrgID, "alg": string(c.CAKeyAlgorithm),
		"rootIssued": c.RootCAIssuedAt, "rootExp": c.RootCAExpiration, "rootSerial": c.RootCASerialNumber,
		"rootCert": c.EncryptedRootCACertificate, "rootKey": c.EncryptedRootCAPrivateKey,
		"serverIssued": c.ServerCAIssuedAt, "serverExp": c.ServerCAExpiration, "serverSerial": c.ServerCASerialNumber,
		"serverCert": c.EncryptedServerCACertificate, "serverChain": c.EncryptedServerCAChain, "serverKey": c.EncryptedServerCAPrivateKey,
		"clientIssued": c.ClientCAIssuedAt, "clientExp": c.ClientCAExpiration, "clientSerial": c.ClientCASerialNumber,
		"clientCert": c.EncryptedClientCACertificate, "clientChain": c.EncryptedClientCAChain, "clientKey": c.EncryptedClientCAPrivateKey,
	})
	r, err := oneRow[orgConfigRow](rows, err, "CreateOrgConfig")
	if r == nil || err != nil {
		return nil, err
	}
	return r.model(), nil
}

func (s *postgres) CreateServerCertificate(ctx context.Context, c *models.ServerCertificate) error {
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO kmip_org_server_certificates ("orgId", "commonName", "altNames", "serialNumber", "keyAlgorithm", "issuedAt", expiration, "encryptedCertificate", "encryptedChain")
		VALUES (@orgId, @commonName, @altNames, @serialNumber, @keyAlgorithm, @issuedAt, @expiration, @certificate, @chain)`, pgx.NamedArgs{
		"orgId": c.OrgID, "commonName": c.CommonName, "altNames": c.AltNames, "serialNumber": c.SerialNumber,
		"keyAlgorithm": string(c.KeyAlgorithm), "issuedAt": c.IssuedAt, "expiration": c.Expiration,
		"certificate": c.EncryptedCertificate, "chain": c.EncryptedChain,
	})
	if err != nil {
		return dbErr("CreateServerCertificate", err)
	}
	return nil
}

func (s *postgres) FindServerCertificateBySerials(ctx context.Context, orgID uuid.UUID, serialNumbers []string) (*models.ServerCertificate, error) {
	type row struct {
		ID           uuid.UUID `db:"id"`
		OrgID        uuid.UUID `db:"orgId"`
		CommonName   string    `db:"commonName"`
		AltNames     *string   `db:"altNames"`
		SerialNumber string    `db:"serialNumber"`
		KeyAlgorithm string    `db:"keyAlgorithm"`
		IssuedAt     time.Time `db:"issuedAt"`
		Expiration   time.Time `db:"expiration"`
		Certificate  []byte    `db:"encryptedCertificate"`
		Chain        []byte    `db:"encryptedChain"`
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT id, "orgId", "commonName", "altNames", "serialNumber", "keyAlgorithm", "issuedAt", expiration, "encryptedCertificate", "encryptedChain"
		FROM kmip_org_server_certificates WHERE "orgId" = @orgId AND "serialNumber" = ANY(@serials) LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID, "serials": serialNumbers})
	r, err := oneRow[row](rows, err, "FindServerCertificateBySerials")
	if r == nil || err != nil {
		return nil, err
	}
	altNames := ""
	if r.AltNames != nil {
		altNames = *r.AltNames
	}
	return &models.ServerCertificate{
		ID: r.ID, OrgID: r.OrgID, CommonName: r.CommonName, AltNames: altNames, SerialNumber: r.SerialNumber,
		KeyAlgorithm: models.KeyAlgorithm(r.KeyAlgorithm), IssuedAt: r.IssuedAt, Expiration: r.Expiration,
		EncryptedCertificate: r.Certificate, EncryptedChain: r.Chain,
	}, nil
}
