package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const uniqueViolation = "23505"

const columns = `id, "orgId", "isActive", url, "searchBase", "searchFilter", "groupSearchBase", "groupSearchFilter",
	"uniqueUserAttribute", "encryptedLdapBindDN", "encryptedLdapBindPass", "encryptedLdapCaCertificate",
	"encryptedLdapClientCertificate", "encryptedLdapClientKeyCertificate", "lastUsed", "createdAt", "updatedAt"`

type row struct {
	ID                                uuid.UUID  `db:"id"`
	OrgID                             uuid.UUID  `db:"orgId"`
	IsActive                          bool       `db:"isActive"`
	URL                               string     `db:"url"`
	SearchBase                        string     `db:"searchBase"`
	SearchFilter                      string     `db:"searchFilter"`
	GroupSearchBase                   string     `db:"groupSearchBase"`
	GroupSearchFilter                 string     `db:"groupSearchFilter"`
	UniqueUserAttribute               string     `db:"uniqueUserAttribute"`
	EncryptedLdapBindDN               []byte     `db:"encryptedLdapBindDN"`
	EncryptedLdapBindPass             []byte     `db:"encryptedLdapBindPass"`
	EncryptedLdapCaCertificate        []byte     `db:"encryptedLdapCaCertificate"`
	EncryptedLdapClientCertificate    []byte     `db:"encryptedLdapClientCertificate"`
	EncryptedLdapClientKeyCertificate []byte     `db:"encryptedLdapClientKeyCertificate"`
	LastUsed                          *time.Time `db:"lastUsed"`
	CreatedAt                         time.Time  `db:"createdAt"`
	UpdatedAt                         time.Time  `db:"updatedAt"`
}

type groupMapRow struct {
	ID           uuid.UUID `db:"id"`
	LdapConfigID uuid.UUID `db:"ldapConfigId"`
	LdapGroupCN  string    `db:"ldapGroupCN"`
	GroupID      uuid.UUID `db:"groupId"`
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query LDAP configuration").WithErrf("ldapconfig.%s: %w", op, err)
}

// one returns the single row of a query, or (nil, nil) when it has none.
func one(rows pgx.Rows, queryErr error, op string) (*models.Config, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return models.Restore(&models.Record{
		ID: r.ID, OrgID: r.OrgID, IsActive: r.IsActive, URL: r.URL, SearchBase: r.SearchBase, SearchFilter: r.SearchFilter,
		GroupSearchBase: r.GroupSearchBase, GroupSearchFilter: r.GroupSearchFilter, UniqueUserAttribute: r.UniqueUserAttribute,
		EncryptedLdapBindDN: r.EncryptedLdapBindDN, EncryptedLdapBindPass: r.EncryptedLdapBindPass,
		EncryptedLdapCaCertificate:        r.EncryptedLdapCaCertificate,
		EncryptedLdapClientCertificate:    r.EncryptedLdapClientCertificate,
		EncryptedLdapClientKeyCertificate: r.EncryptedLdapClientKeyCertificate,
		LastUsed:                          r.LastUsed, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}), nil
}

func (s *postgres) FindByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+columns+` FROM ldap_configs WHERE "orgId" = @orgId LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID})
	return one(rows, err, "FindByOrgID")
}

func (s *postgres) FindActiveByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error) {
	rows, err := s.conn.Reader(from).Query(ctx,
		`SELECT `+columns+` FROM ldap_configs WHERE "orgId" = @orgId AND "isActive" = true LIMIT 1`, pgx.NamedArgs{"orgId": orgID})
	return one(rows, err, "FindActiveByOrgID")
}

func (s *postgres) FindInOrg(ctx context.Context, id, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error) {
	rows, err := s.conn.Reader(from).Query(ctx,
		`SELECT `+columns+` FROM ldap_configs WHERE id = @id AND "orgId" = @orgId LIMIT 1`, pgx.NamedArgs{"id": id, "orgId": orgID})
	return one(rows, err, "FindInOrg")
}

func (s *postgres) ListActiveOrgIDs(ctx context.Context, orgIDs []uuid.UUID, from pgtx.ReadFrom) ([]uuid.UUID, error) {
	if len(orgIDs) == 0 {
		return []uuid.UUID{}, nil
	}
	rows, err := s.conn.Reader(from).Query(ctx,
		`SELECT DISTINCT "orgId" FROM ldap_configs WHERE "orgId" = ANY(@orgIds::uuid[]) AND "isActive" = true`,
		pgx.NamedArgs{"orgIds": orgIDs})
	if err != nil {
		return nil, dbErr("ListActiveOrgIDs", err)
	}
	active, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, dbErr("ListActiveOrgIDs", err)
	}
	return active, nil
}

func settingsArgs(rec *models.Record) pgx.NamedArgs {
	return pgx.NamedArgs{
		"id": rec.ID, "orgId": rec.OrgID, "isActive": rec.IsActive, "url": rec.URL, "searchBase": rec.SearchBase,
		"searchFilter": rec.SearchFilter, "groupSearchBase": rec.GroupSearchBase, "groupSearchFilter": rec.GroupSearchFilter,
		"uniqueUserAttribute": rec.UniqueUserAttribute, "bindDN": rec.EncryptedLdapBindDN, "bindPass": rec.EncryptedLdapBindPass,
		"caCertificate": rec.EncryptedLdapCaCertificate, "clientCertificate": rec.EncryptedLdapClientCertificate,
		"clientKey": rec.EncryptedLdapClientKeyCertificate, "lastUsed": rec.LastUsed,
		"createdAt": rec.CreatedAt, "updatedAt": rec.UpdatedAt,
	}
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == uniqueViolation
}

func (s *postgres) Insert(ctx context.Context, config *models.Config) (*models.Config, error) {
	rec := config.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO ldap_configs (`+columns+`)
		VALUES (@id, @orgId, @isActive, @url, @searchBase, @searchFilter, @groupSearchBase, @groupSearchFilter,
			@uniqueUserAttribute, @bindDN, @bindPass, @caCertificate, @clientCertificate, @clientKey, @lastUsed,
			@createdAt, @updatedAt)
		RETURNING `+columns, settingsArgs(rec))
	saved, err := one(rows, err, "Insert")
	if isUniqueViolation(err) {
		return nil, AlreadyExists(rec.OrgID)
	}
	return saved, err
}

func (s *postgres) SaveConfiguration(ctx context.Context, config *models.Config) (*models.Config, error) {
	args := settingsArgs(config.Record())
	args["resetLastUsed"] = config.IsLastUsedReset()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE ldap_configs SET
			"isActive" = @isActive, url = @url, "searchBase" = @searchBase, "searchFilter" = @searchFilter,
			"groupSearchBase" = @groupSearchBase, "groupSearchFilter" = @groupSearchFilter,
			"uniqueUserAttribute" = @uniqueUserAttribute, "encryptedLdapBindDN" = @bindDN,
			"encryptedLdapBindPass" = @bindPass, "encryptedLdapCaCertificate" = @caCertificate,
			"encryptedLdapClientCertificate" = @clientCertificate, "encryptedLdapClientKeyCertificate" = @clientKey,
			"lastUsed" = CASE WHEN @resetLastUsed::boolean THEN NULL ELSE "lastUsed" END
		WHERE id = @id RETURNING `+columns, args)
	return one(rows, err, "SaveConfiguration")
}

func (s *postgres) SaveLastUsed(ctx context.Context, config *models.Config) error {
	rec := config.Record()
	_, err := s.conn.Writer().Exec(ctx, `UPDATE ldap_configs SET "lastUsed" = @lastUsed WHERE id = @id`,
		pgx.NamedArgs{"id": rec.ID, "lastUsed": rec.LastUsed})
	if err != nil {
		return dbErr("SaveLastUsed", err)
	}
	return nil
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Config, error) {
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM ldap_configs WHERE id = @id RETURNING `+columns, pgx.NamedArgs{"id": id})
	return one(rows, err, "Delete")
}

const groupMapColumns = `id, "ldapConfigId", "ldapGroupCN", "groupId"`

func groupMaps(rows pgx.Rows, queryErr error, op string) ([]*models.GroupMap, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[groupMapRow])
	if err != nil {
		return nil, dbErr(op, err)
	}
	maps := make([]*models.GroupMap, len(found))
	for i, r := range found {
		maps[i] = &models.GroupMap{ID: r.ID, LdapConfigID: r.LdapConfigID, LdapGroupCN: r.LdapGroupCN, GroupID: r.GroupID}
	}
	return maps, nil
}

func firstGroupMap(maps []*models.GroupMap, err error) (*models.GroupMap, error) {
	if err != nil || len(maps) == 0 {
		return nil, err
	}
	return maps[0], nil
}

func (s *postgres) ListGroupMaps(ctx context.Context, ldapConfigID uuid.UUID, from pgtx.ReadFrom) ([]*models.GroupMap, error) {
	rows, err := s.conn.Reader(from).Query(ctx,
		`SELECT `+groupMapColumns+` FROM ldap_group_maps WHERE "ldapConfigId" = @ldapConfigId`,
		pgx.NamedArgs{"ldapConfigId": ldapConfigID})
	return groupMaps(rows, err, "ListGroupMaps")
}

func (s *postgres) CountGroupMaps(ctx context.Context, ldapConfigID uuid.UUID, from pgtx.ReadFrom) (int, error) {
	var count int
	err := s.conn.Reader(from).QueryRow(ctx, `SELECT count(id) FROM ldap_group_maps WHERE "ldapConfigId" = @ldapConfigId`,
		pgx.NamedArgs{"ldapConfigId": ldapConfigID}).Scan(&count)
	if err != nil {
		return 0, dbErr("CountGroupMaps", err)
	}
	return count, nil
}

func (s *postgres) InsertGroupMap(ctx context.Context, groupMap *models.GroupMap) (*models.GroupMap, error) {
	// ON CONFLICT rather than catching the violation: a failed statement would abort the caller's transaction.
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO ldap_group_maps (`+groupMapColumns+`) VALUES (@id, @ldapConfigId, @ldapGroupCN, @groupId)
		ON CONFLICT ("ldapGroupCN", "groupId", "ldapConfigId") DO NOTHING
		RETURNING `+groupMapColumns,
		pgx.NamedArgs{"id": groupMap.ID, "ldapConfigId": groupMap.LdapConfigID, "ldapGroupCN": groupMap.LdapGroupCN, "groupId": groupMap.GroupID})
	return firstGroupMap(groupMaps(rows, err, "InsertGroupMap"))
}

func (s *postgres) DeleteGroupMap(ctx context.Context, ldapConfigID, id uuid.UUID) (*models.GroupMap, error) {
	rows, err := s.conn.Writer().Query(ctx,
		`DELETE FROM ldap_group_maps WHERE "ldapConfigId" = @ldapConfigId AND id = @id RETURNING `+groupMapColumns,
		pgx.NamedArgs{"ldapConfigId": ldapConfigID, "id": id})
	return firstGroupMap(groupMaps(rows, err, "DeleteGroupMap"))
}
