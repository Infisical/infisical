package store

import (
	"context"
	"errors"
	"github.com/infisical/api/internal/platform/auth"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type identityPostgres struct{ conn pgtx.Conn }

func NewIdentityPostgres(conn pgtx.Conn) IdentityStore { return &identityPostgres{conn: conn} }

const identityColumns = `id, name, "orgId", "projectId", "hasDeleteProtection", "isDisabled", "authMethod", "createdAt", "updatedAt", xmin::text AS version`

type identityRow struct {
	ID                  string    `db:"id"`
	Name                string    `db:"name"`
	OrgID               string    `db:"orgId"`
	ProjectID           *string   `db:"projectId"`
	HasDeleteProtection bool      `db:"hasDeleteProtection"`
	IsDisabled          bool      `db:"isDisabled"`
	AuthMethod          *string   `db:"authMethod"`
	CreatedAt           time.Time `db:"createdAt"`
	UpdatedAt           time.Time `db:"updatedAt"`
	Version             string    `db:"version"`
}

func (r *identityRow) model() *models.Identity {
	return models.RestoreIdentity(models.IdentityRecord{
		ID: r.ID, Name: r.Name, OrgID: r.OrgID, ProjectID: r.ProjectID, HasDeleteProtection: r.HasDeleteProtection,
		IsDisabled: r.IsDisabled, AuthMethod: r.AuthMethod, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, Version: r.Version,
	})
}

func identityErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query identities").WithErrf("%s: %w", op, err)
}

func (s *identityPostgres) findByID(ctx context.Context, db pg.Querier, identityID string) (*models.Identity, error) {
	if !isUUID(identityID) {
		return nil, nil //nolint:nilnil // absent row
	}
	rows, err := db.Query(ctx, `SELECT `+identityColumns+` FROM identities WHERE id = @id`, pgx.NamedArgs{"id": identityID})
	if err != nil {
		return nil, identityErr("identity.FindByID", err)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[identityRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row
	}
	if err != nil {
		return nil, identityErr("identity.FindByID", err)
	}
	return r.model(), nil
}

func (s *identityPostgres) FindByID(ctx context.Context, identityID string) (*models.Identity, error) {
	return s.findByID(ctx, s.conn.Reader(pgtx.Replica), identityID)
}

func (s *identityPostgres) FindByIDOnPrimary(ctx context.Context, identityID string) (*models.Identity, error) {
	return s.findByID(ctx, s.conn.Reader(pgtx.Primary), identityID)
}

func (s *identityPostgres) FindByIDs(ctx context.Context, identityIDs []string) ([]*models.Identity, error) {
	ids := make([]string, 0, len(identityIDs))
	for _, id := range identityIDs {
		if isUUID(id) {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+identityColumns+` FROM identities WHERE id = ANY(@ids::uuid[])`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, identityErr("identity.FindByIDs", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[identityRow])
	if err != nil {
		return nil, identityErr("identity.FindByIDs", err)
	}
	identities := make([]*models.Identity, len(found))
	for i := range found {
		identities[i] = found[i].model()
	}
	return identities, nil
}

func (s *identityPostgres) SearchByName(ctx context.Context, term string, offset, limit int) ([]*models.Identity, int, error) {
	args := pgx.NamedArgs{"term": "%" + sqlfilter.EscapeLike(term) + "%", "offset": offset, "limit": limit}
	where := ""
	if term != "" {
		where = ` WHERE name ILIKE @term`
	}
	reader := s.conn.Reader(pgtx.Replica)
	rows, err := reader.Query(ctx, `SELECT `+identityColumns+` FROM identities`+where+` ORDER BY name LIMIT @limit OFFSET @offset`, args)
	if err != nil {
		return nil, 0, identityErr("Get identities by filter", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[identityRow])
	if err != nil {
		return nil, 0, identityErr("Get identities by filter", err)
	}
	var total int
	if err := reader.QueryRow(ctx, `SELECT count(*) FROM identities`+where, args).Scan(&total); err != nil {
		return nil, 0, identityErr("Get identities by filter", err)
	}
	identities := make([]*models.Identity, len(found))
	for i := range found {
		identities[i] = found[i].model()
	}
	return identities, total, nil
}

func (s *identityPostgres) ListOwned(ctx context.Context, filter OwnedFilter) ([]*models.Identity, int, error) {
	if !isUUID(filter.OrgID) {
		return nil, 0, nil
	}
	where := ` FROM identities WHERE "orgId" = @orgId::uuid AND "projectId" IS NOT DISTINCT FROM @projectId AND (@search = '' OR name ILIKE @pattern)`
	escaped := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(filter.Search)
	args := pgx.NamedArgs{
		"orgId": filter.OrgID, "projectId": filter.ProjectID, "search": filter.Search, "pattern": "%" + escaped + "%",
		"limit": filter.Limit, "offset": filter.Offset,
	}
	db := s.conn.Reader(pgtx.Replica)
	var total int
	if err := db.QueryRow(ctx, `SELECT COUNT(id)`+where, args).Scan(&total); err != nil {
		return nil, 0, identityErr("identity.ListOwned", err)
	}
	rows, err := db.Query(ctx, `SELECT `+identityColumns+where+` LIMIT NULLIF(@limit::int, 0) OFFSET @offset::int`, args)
	if err != nil {
		return nil, 0, identityErr("identity.ListOwned", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[identityRow])
	if err != nil {
		return nil, 0, identityErr("identity.ListOwned", err)
	}
	identities := make([]*models.Identity, len(found))
	for i := range found {
		identities[i] = found[i].model()
	}
	return identities, total, nil
}

func (s *identityPostgres) Insert(ctx context.Context, identity *models.Identity) error {
	r := identity.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO identities (id, name, "orgId", "projectId", "hasDeleteProtection", "isDisabled", "authMethod", "createdAt", "updatedAt")
		VALUES (@id, @name, @orgId, @projectId, @hasDeleteProtection, @isDisabled, @authMethod, @createdAt, @updatedAt)`,
		pgx.NamedArgs{
			"id": r.ID, "name": r.Name, "orgId": r.OrgID, "projectId": r.ProjectID, "hasDeleteProtection": r.HasDeleteProtection,
			"isDisabled": r.IsDisabled, "authMethod": r.AuthMethod, "createdAt": r.CreatedAt, "updatedAt": r.UpdatedAt,
		})
	if err != nil {
		return identityErr("identity.Insert", err)
	}
	return nil
}

func (s *identityPostgres) Update(ctx context.Context, identity *models.Identity) error {
	r := identity.Record()
	if r.Version == "" {
		return errutil.InternalServer("Identity was saved without being read from its store")
	}
	db := s.conn.Writer()
	tag, err := db.Exec(ctx, `
		UPDATE identities SET name = @name, "hasDeleteProtection" = @hasDeleteProtection, "isDisabled" = @isDisabled
		WHERE id = @id AND xmin::text = @version`,
		pgx.NamedArgs{"id": r.ID, "name": r.Name, "hasDeleteProtection": r.HasDeleteProtection, "isDisabled": r.IsDisabled, "version": r.Version})
	if err != nil {
		return identityErr("identity.Update", err)
	}
	if tag.RowsAffected() > 0 {
		return nil
	}
	var exists bool
	if err := db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM identities WHERE id = @id)`, pgx.NamedArgs{"id": r.ID}).Scan(&exists); err != nil {
		return identityErr("identity.Update exists", err)
	}
	if exists {
		return models.StaleSaveError("The identity")
	}
	return models.GoneSaveError("The identity")
}

func (s *identityPostgres) DeleteByID(ctx context.Context, identityID string) (bool, error) {
	if !isUUID(identityID) {
		return false, nil
	}
	tag, err := s.conn.Writer().Exec(ctx, `DELETE FROM identities WHERE id = @id`, pgx.NamedArgs{"id": identityID})
	if err != nil {
		return false, identityErr("identity.DeleteByID", err)
	}
	return tag.RowsAffected() > 0, nil
}

// authMethodTables is in the order the API lists an identity's auth methods.
var authMethodTables = []struct {
	table  string
	method auth.IdentityAuthMethod
}{
	{"identity_universal_auths", auth.IdentityAuthMethodUniversal},
	{"identity_gcp_auths", auth.IdentityAuthMethodGCP},
	{"identity_alicloud_auths", auth.IdentityAuthMethodAliCloud},
	{"identity_aws_auths", auth.IdentityAuthMethodAWS},
	{"identity_kubernetes_auths", auth.IdentityAuthMethodKubernetes},
	{"identity_oci_auths", auth.IdentityAuthMethodOCI},
	{"identity_oidc_auths", auth.IdentityAuthMethodOIDC},
	{"identity_azure_auths", auth.IdentityAuthMethodAzure},
	{"identity_token_auths", auth.IdentityAuthMethodToken},
	{"identity_jwt_auths", auth.IdentityAuthMethodJWT},
	{"identity_ldap_auths", auth.IdentityAuthMethodLDAP},
	{"identity_tls_cert_auths", auth.IdentityAuthMethodTLSCert},
	{"identity_spiffe_auths", auth.IdentityAuthMethodSPIFFE},
}

func (s *identityPostgres) ListAuthMethods(ctx context.Context, identityID string) ([]auth.IdentityAuthMethod, error) {
	if !isUUID(identityID) {
		return nil, nil
	}
	exists := make([]string, len(authMethodTables))
	for i, t := range authMethodTables {
		exists[i] = `EXISTS (SELECT 1 FROM ` + t.table + ` WHERE "identityId" = @id)`
	}
	configured := make([]bool, len(authMethodTables))
	targets := make([]any, len(configured))
	for i := range configured {
		targets[i] = &configured[i]
	}
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT `+strings.Join(exists, ", "), pgx.NamedArgs{"id": identityID}).Scan(targets...)
	if err != nil {
		return nil, identityErr("identity.ListAuthMethods", err)
	}
	var methods []auth.IdentityAuthMethod
	for i, t := range authMethodTables {
		if configured[i] {
			methods = append(methods, t.method)
		}
	}
	return methods, nil
}
