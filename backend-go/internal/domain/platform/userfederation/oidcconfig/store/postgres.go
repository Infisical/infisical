package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, "orgId", "configurationType", "discoveryURL", issuer, "authorizationEndpoint", "tokenEndpoint",
	"userinfoEndpoint", "jwksUri", "allowedEmailDomains", "isActive", "manageGroupMemberships", "jwtSignatureAlgorithm",
	"mfaClaimName", "mfaAmrValues", "groupsClaimName", "additionalScopes", "encryptedOidcClientId",
	"encryptedOidcClientSecret", "lastUsed", "createdAt", "updatedAt"`

type row struct {
	ID                        uuid.UUID  `db:"id"`
	OrgID                     uuid.UUID  `db:"orgId"`
	ConfigurationType         string     `db:"configurationType"`
	DiscoveryURL              *string    `db:"discoveryURL"`
	Issuer                    *string    `db:"issuer"`
	AuthorizationEndpoint     *string    `db:"authorizationEndpoint"`
	TokenEndpoint             *string    `db:"tokenEndpoint"`
	UserinfoEndpoint          *string    `db:"userinfoEndpoint"`
	JwksURI                   *string    `db:"jwksUri"`
	AllowedEmailDomains       *string    `db:"allowedEmailDomains"`
	IsActive                  bool       `db:"isActive"`
	ManageGroupMemberships    bool       `db:"manageGroupMemberships"`
	JwtSignatureAlgorithm     string     `db:"jwtSignatureAlgorithm"`
	MfaClaimName              string     `db:"mfaClaimName"`
	MfaAmrValues              []string   `db:"mfaAmrValues"`
	GroupsClaimName           string     `db:"groupsClaimName"`
	AdditionalScopes          []string   `db:"additionalScopes"`
	EncryptedOidcClientID     []byte     `db:"encryptedOidcClientId"`
	EncryptedOidcClientSecret []byte     `db:"encryptedOidcClientSecret"`
	LastUsed                  *time.Time `db:"lastUsed"`
	CreatedAt                 time.Time  `db:"createdAt"`
	UpdatedAt                 time.Time  `db:"updatedAt"`
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query OIDC configuration").WithErrf("oidcconfig.%s: %w", op, err)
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
		ID: r.ID, OrgID: r.OrgID, ConfigurationType: models.ConfigurationType(r.ConfigurationType),
		DiscoveryURL: r.DiscoveryURL, Issuer: r.Issuer, AuthorizationEndpoint: r.AuthorizationEndpoint,
		TokenEndpoint: r.TokenEndpoint, UserinfoEndpoint: r.UserinfoEndpoint, JwksURI: r.JwksURI,
		AllowedEmailDomains: r.AllowedEmailDomains, IsActive: r.IsActive, ManageGroupMemberships: r.ManageGroupMemberships,
		JwtSignatureAlgorithm: r.JwtSignatureAlgorithm, MfaClaimName: r.MfaClaimName, MfaAmrValues: r.MfaAmrValues,
		GroupsClaimName: r.GroupsClaimName, AdditionalScopes: r.AdditionalScopes,
		EncryptedOidcClientID: r.EncryptedOidcClientID, EncryptedOidcClientSecret: r.EncryptedOidcClientSecret,
		LastUsed: r.LastUsed, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}), nil
}

func (s *postgres) FindByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+columns+` FROM oidc_configs WHERE "orgId" = @orgId LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID})
	return one(rows, err, "FindByOrgID")
}

func (s *postgres) FindActiveByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error) {
	rows, err := s.conn.Reader(from).Query(ctx,
		`SELECT `+columns+` FROM oidc_configs WHERE "orgId" = @orgId AND "isActive" = true LIMIT 1`, pgx.NamedArgs{"orgId": orgID})
	return one(rows, err, "FindActiveByOrgID")
}

func settingsArgs(rec *models.Record) pgx.NamedArgs {
	return pgx.NamedArgs{
		"id": rec.ID, "orgId": rec.OrgID, "configurationType": string(rec.ConfigurationType),
		"discoveryURL": rec.DiscoveryURL, "issuer": rec.Issuer, "authorizationEndpoint": rec.AuthorizationEndpoint,
		"tokenEndpoint": rec.TokenEndpoint, "userinfoEndpoint": rec.UserinfoEndpoint, "jwksUri": rec.JwksURI,
		"allowedEmailDomains": rec.AllowedEmailDomains, "isActive": rec.IsActive,
		"manageGroupMemberships": rec.ManageGroupMemberships, "jwtSignatureAlgorithm": rec.JwtSignatureAlgorithm,
		"mfaClaimName": rec.MfaClaimName, "mfaAmrValues": rec.MfaAmrValues, "groupsClaimName": rec.GroupsClaimName,
		"additionalScopes": rec.AdditionalScopes, "clientId": rec.EncryptedOidcClientID,
		"clientSecret": rec.EncryptedOidcClientSecret, "lastUsed": rec.LastUsed,
		"createdAt": rec.CreatedAt, "updatedAt": rec.UpdatedAt,
	}
}

func (s *postgres) Insert(ctx context.Context, config *models.Config) (*models.Config, error) {
	rec := config.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO oidc_configs (`+columns+`)
		VALUES (@id, @orgId, @configurationType, @discoveryURL, @issuer, @authorizationEndpoint, @tokenEndpoint,
			@userinfoEndpoint, @jwksUri, @allowedEmailDomains, @isActive, @manageGroupMemberships, @jwtSignatureAlgorithm,
			@mfaClaimName, @mfaAmrValues, @groupsClaimName, @additionalScopes, @clientId, @clientSecret, @lastUsed,
			@createdAt, @updatedAt)
		RETURNING `+columns, settingsArgs(rec))
	saved, err := one(rows, err, "Insert")
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return nil, AlreadyExists(rec.OrgID)
	}
	return saved, err
}

func (s *postgres) SaveConfiguration(ctx context.Context, config *models.Config) (*models.Config, error) {
	args := settingsArgs(config.Record())
	args["resetLastUsed"] = config.IsLastUsedReset()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE oidc_configs SET
			"configurationType" = @configurationType, "discoveryURL" = @discoveryURL, issuer = @issuer,
			"authorizationEndpoint" = @authorizationEndpoint, "tokenEndpoint" = @tokenEndpoint,
			"userinfoEndpoint" = @userinfoEndpoint, "jwksUri" = @jwksUri, "allowedEmailDomains" = @allowedEmailDomains,
			"isActive" = @isActive, "manageGroupMemberships" = @manageGroupMemberships,
			"jwtSignatureAlgorithm" = @jwtSignatureAlgorithm, "mfaClaimName" = @mfaClaimName,
			"mfaAmrValues" = @mfaAmrValues, "groupsClaimName" = @groupsClaimName, "additionalScopes" = @additionalScopes,
			"encryptedOidcClientId" = @clientId, "encryptedOidcClientSecret" = @clientSecret,
			"lastUsed" = CASE WHEN @resetLastUsed::boolean THEN NULL ELSE "lastUsed" END
		WHERE id = @id RETURNING `+columns, args)
	return one(rows, err, "SaveConfiguration")
}

func (s *postgres) SaveLastUsed(ctx context.Context, config *models.Config) error {
	rec := config.Record()
	_, err := s.conn.Writer().Exec(ctx, `UPDATE oidc_configs SET "lastUsed" = @lastUsed WHERE id = @id`,
		pgx.NamedArgs{"id": rec.ID, "lastUsed": rec.LastUsed})
	if err != nil {
		return dbErr("SaveLastUsed", err)
	}
	return nil
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Config, error) {
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM oidc_configs WHERE id = @id RETURNING `+columns, pgx.NamedArgs{"id": id})
	return one(rows, err, "Delete")
}
