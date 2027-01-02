package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/iputil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	staleAuthMethodSubject = "The identity's authentication settings"
	goneAuthMethodSubject  = "The identity's auth method"
)

func authMethodErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query identity auth method").WithErrf("%s: %w", op, err)
}

func encodeTrustedIPs(ips []iputil.TrustedIP) ([]byte, error) {
	if ips == nil {
		ips = []iputil.TrustedIP{}
	}
	return json.Marshal(ips)
}

func decodeTrustedIPs(raw []byte) ([]iputil.TrustedIP, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var ips []iputil.TrustedIP
	if err := json.Unmarshal(raw, &ips); err != nil {
		return nil, err
	}
	return ips, nil
}

// savedOverStaleOrGone tells a lost optimistic save from a save of a row that no longer exists.
func savedOverStaleOrGone(ctx context.Context, db pg.Querier, table, id string) error {
	var exists bool
	if err := db.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM `+table+` WHERE id = @id)`, pgx.NamedArgs{"id": id}).Scan(&exists); err != nil {
		return authMethodErr(table+" exists", err)
	}
	if exists {
		return models.StaleSaveError(staleAuthMethodSubject)
	}
	return models.GoneSaveError(goneAuthMethodSubject)
}

type tokenAuthPostgres struct{ conn pgtx.Conn }

func NewTokenAuthPostgres(conn pgtx.Conn) TokenAuthStore { return &tokenAuthPostgres{conn: conn} }

const tokenAuthColumns = `id, "identityId", "accessTokenTTL", "accessTokenMaxTTL", "accessTokenNumUsesLimit", "accessTokenPeriod",
	"accessTokenTrustedIps", "createdAt", "updatedAt", xmin::text AS version`

type tokenAuthRow struct {
	ID           string    `db:"id"`
	IdentityID   string    `db:"identityId"`
	TTL          int64     `db:"accessTokenTTL"`
	MaxTTL       int64     `db:"accessTokenMaxTTL"`
	NumUsesLimit int64     `db:"accessTokenNumUsesLimit"`
	Period       int64     `db:"accessTokenPeriod"`
	TrustedIPs   []byte    `db:"accessTokenTrustedIps"`
	CreatedAt    time.Time `db:"createdAt"`
	UpdatedAt    time.Time `db:"updatedAt"`
	Version      string    `db:"version"`
}

func (r *tokenAuthRow) record() (models.AuthMethodConfigRecord, error) {
	ips, err := decodeTrustedIPs(r.TrustedIPs)
	if err != nil {
		return models.AuthMethodConfigRecord{}, err
	}
	return models.AuthMethodConfigRecord{
		ID: r.ID, IdentityID: r.IdentityID,
		Policy:    models.AccessTokenPolicyRecord{TTL: r.TTL, MaxTTL: r.MaxTTL, NumUsesLimit: r.NumUsesLimit, Period: r.Period, TrustedIPs: ips},
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, Version: r.Version,
	}, nil
}

func collectTokenAuth(rows pgx.Rows, op string) (*models.TokenAuth, error) {
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[tokenAuthRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, authMethodErr(op, err)
	}
	rec, err := r.record()
	if err != nil {
		return nil, authMethodErr(op, err)
	}
	return models.RestoreTokenAuth(rec), nil
}

func (s *tokenAuthPostgres) find(ctx context.Context, db pg.Querier, identityID string) (*models.TokenAuth, error) {
	if !isUUID(identityID) {
		return nil, nil
	}
	rows, err := db.Query(ctx, `SELECT `+tokenAuthColumns+` FROM identity_token_auths WHERE "identityId" = @identityId`, pgx.NamedArgs{"identityId": identityID})
	if err != nil {
		return nil, authMethodErr("tokenAuth.FindByIdentityID", err)
	}
	return collectTokenAuth(rows, "tokenAuth.FindByIdentityID")
}

func (s *tokenAuthPostgres) FindByIdentityID(ctx context.Context, identityID string) (*models.TokenAuth, error) {
	return s.find(ctx, s.conn.Reader(pgtx.Replica), identityID)
}

func (s *tokenAuthPostgres) FindByIdentityIDOnPrimary(ctx context.Context, identityID string) (*models.TokenAuth, error) {
	return s.find(ctx, s.conn.Reader(pgtx.Primary), identityID)
}

func (s *tokenAuthPostgres) Insert(ctx context.Context, tokenAuth *models.TokenAuth) (*models.TokenAuth, error) {
	r := tokenAuth.Record()
	ips, err := encodeTrustedIPs(r.Policy.TrustedIPs)
	if err != nil {
		return nil, authMethodErr("tokenAuth.Insert", err)
	}
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO identity_token_auths (id, "identityId", "accessTokenTTL", "accessTokenMaxTTL", "accessTokenNumUsesLimit", "accessTokenPeriod", "accessTokenTrustedIps")
		VALUES (@id, @identityId, @ttl, @maxTTL, @numUsesLimit, @period, @trustedIps)
		RETURNING `+tokenAuthColumns,
		pgx.NamedArgs{"id": r.ID, "identityId": r.IdentityID, "ttl": r.Policy.TTL, "maxTTL": r.Policy.MaxTTL,
			"numUsesLimit": r.Policy.NumUsesLimit, "period": r.Policy.Period, "trustedIps": ips})
	if err != nil {
		return nil, authMethodErr("tokenAuth.Insert", err)
	}
	return collectTokenAuth(rows, "tokenAuth.Insert")
}

func (s *tokenAuthPostgres) Update(ctx context.Context, tokenAuth *models.TokenAuth) (*models.TokenAuth, error) {
	r := tokenAuth.Record()
	if r.Version == "" {
		return nil, errutil.InternalServer("IdentityTokenAuth was saved without being read from its store")
	}
	ips, err := encodeTrustedIPs(r.Policy.TrustedIPs)
	if err != nil {
		return nil, authMethodErr("tokenAuth.Update", err)
	}
	db := s.conn.Writer()
	rows, err := db.Query(ctx, `
		UPDATE identity_token_auths SET "accessTokenTTL" = @ttl, "accessTokenMaxTTL" = @maxTTL, "accessTokenNumUsesLimit" = @numUsesLimit,
			"accessTokenPeriod" = @period, "accessTokenTrustedIps" = @trustedIps
		WHERE id = @id AND xmin::text = @version
		RETURNING `+tokenAuthColumns,
		pgx.NamedArgs{"id": r.ID, "version": r.Version, "ttl": r.Policy.TTL, "maxTTL": r.Policy.MaxTTL,
			"numUsesLimit": r.Policy.NumUsesLimit, "period": r.Policy.Period, "trustedIps": ips})
	if err != nil {
		return nil, authMethodErr("tokenAuth.Update", err)
	}
	stored, err := collectTokenAuth(rows, "tokenAuth.Update")
	if err != nil {
		return nil, err
	}
	if stored == nil {
		return nil, savedOverStaleOrGone(ctx, db, "identity_token_auths", r.ID)
	}
	return stored, nil
}

func (s *tokenAuthPostgres) DeleteByIdentityID(ctx context.Context, identityID string) (*models.TokenAuth, error) {
	if !isUUID(identityID) {
		return nil, nil
	}
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM identity_token_auths WHERE "identityId" = @identityId RETURNING `+tokenAuthColumns,
		pgx.NamedArgs{"identityId": identityID})
	if err != nil {
		return nil, authMethodErr("tokenAuth.DeleteByIdentityID", err)
	}
	return collectTokenAuth(rows, "tokenAuth.DeleteByIdentityID")
}

func (s *tokenAuthPostgres) FindTrustedIPs(ctx context.Context, identityID string) ([]iputil.TrustedIP, bool, error) {
	return findTrustedIPs(ctx, s.conn, "identity_token_auths", identityID)
}

// findTrustedIPs reads the primary: a trusted IP change must refuse the next request, not the next replica sync.
func findTrustedIPs(ctx context.Context, conn pgtx.Conn, table, identityID string) ([]iputil.TrustedIP, bool, error) {
	if !isUUID(identityID) {
		return nil, false, nil
	}
	var raw []byte
	err := conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT "accessTokenTrustedIps" FROM `+table+` WHERE "identityId" = @identityId`,
		pgx.NamedArgs{"identityId": identityID}).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, authMethodErr(table+" FindTrustedIPs", err)
	}
	ips, err := decodeTrustedIPs(raw)
	if err != nil {
		return nil, false, authMethodErr(table+" FindTrustedIPs", err)
	}
	return ips, true, nil
}

type universalAuthPostgres struct{ conn pgtx.Conn }

func NewUniversalAuthPostgres(conn pgtx.Conn) UniversalAuthStore {
	return &universalAuthPostgres{conn: conn}
}

const universalAuthColumns = `id, "identityId", "clientId", "accessTokenTTL", "accessTokenMaxTTL", "accessTokenNumUsesLimit", "accessTokenPeriod",
	"accessTokenTrustedIps", "clientSecretTrustedIps", "lockoutEnabled", "lockoutThreshold", "lockoutDurationSeconds", "lockoutCounterResetSeconds",
	"createdAt", "updatedAt", xmin::text AS version`

type universalAuthRow struct {
	ID                  string    `db:"id"`
	IdentityID          string    `db:"identityId"`
	ClientID            string    `db:"clientId"`
	TTL                 int64     `db:"accessTokenTTL"`
	MaxTTL              int64     `db:"accessTokenMaxTTL"`
	NumUsesLimit        int64     `db:"accessTokenNumUsesLimit"`
	Period              int64     `db:"accessTokenPeriod"`
	TrustedIPs          []byte    `db:"accessTokenTrustedIps"`
	ClientSecretIPs     []byte    `db:"clientSecretTrustedIps"`
	LockoutEnabled      bool      `db:"lockoutEnabled"`
	LockoutThreshold    int64     `db:"lockoutThreshold"`
	LockoutDuration     int64     `db:"lockoutDurationSeconds"`
	LockoutCounterReset int64     `db:"lockoutCounterResetSeconds"`
	CreatedAt           time.Time `db:"createdAt"`
	UpdatedAt           time.Time `db:"updatedAt"`
	Version             string    `db:"version"`
}

func collectUniversalAuth(rows pgx.Rows, op string) (*models.UniversalAuth, error) {
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[universalAuthRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, authMethodErr(op, err)
	}
	tokenIPs, err := decodeTrustedIPs(r.TrustedIPs)
	if err != nil {
		return nil, authMethodErr(op, err)
	}
	secretIPs, err := decodeTrustedIPs(r.ClientSecretIPs)
	if err != nil {
		return nil, authMethodErr(op, err)
	}
	return models.RestoreUniversalAuth(models.UniversalAuthRecord{
		AuthMethodConfigRecord: models.AuthMethodConfigRecord{
			ID: r.ID, IdentityID: r.IdentityID,
			Policy:    models.AccessTokenPolicyRecord{TTL: r.TTL, MaxTTL: r.MaxTTL, NumUsesLimit: r.NumUsesLimit, Period: r.Period, TrustedIPs: tokenIPs},
			CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, Version: r.Version,
		},
		Lockout: models.LockoutPolicyRecord{
			Enabled: r.LockoutEnabled, Threshold: r.LockoutThreshold, DurationSeconds: r.LockoutDuration, CounterResetSeconds: r.LockoutCounterReset,
		},
		ClientID:               r.ClientID,
		ClientSecretTrustedIPs: secretIPs,
	}), nil
}

func (s *universalAuthPostgres) findWhere(ctx context.Context, db pg.Querier, column, value, op string) (*models.UniversalAuth, error) {
	rows, err := db.Query(ctx, `SELECT `+universalAuthColumns+` FROM identity_universal_auths WHERE "`+column+`" = @value`, pgx.NamedArgs{"value": value})
	if err != nil {
		return nil, authMethodErr(op, err)
	}
	return collectUniversalAuth(rows, op)
}

func (s *universalAuthPostgres) FindByIdentityID(ctx context.Context, identityID string) (*models.UniversalAuth, error) {
	if !isUUID(identityID) {
		return nil, nil
	}
	return s.findWhere(ctx, s.conn.Reader(pgtx.Replica), "identityId", identityID, "universalAuth.FindByIdentityID")
}

func (s *universalAuthPostgres) FindByIdentityIDOnPrimary(ctx context.Context, identityID string) (*models.UniversalAuth, error) {
	if !isUUID(identityID) {
		return nil, nil
	}
	return s.findWhere(ctx, s.conn.Reader(pgtx.Primary), "identityId", identityID, "universalAuth.FindByIdentityIDOnPrimary")
}

func (s *universalAuthPostgres) FindByClientID(ctx context.Context, clientID string) (*models.UniversalAuth, error) {
	return s.findWhere(ctx, s.conn.Reader(pgtx.Replica), "clientId", clientID, "universalAuth.FindByClientID")
}

func universalAuthArgs(r models.UniversalAuthRecord) (pgx.NamedArgs, error) {
	tokenIPs, err := encodeTrustedIPs(r.Policy.TrustedIPs)
	if err != nil {
		return nil, err
	}
	secretIPs, err := encodeTrustedIPs(r.ClientSecretTrustedIPs)
	if err != nil {
		return nil, err
	}
	return pgx.NamedArgs{
		"id": r.ID, "identityId": r.IdentityID, "clientId": r.ClientID, "version": r.Version,
		"ttl": r.Policy.TTL, "maxTTL": r.Policy.MaxTTL, "numUsesLimit": r.Policy.NumUsesLimit, "period": r.Policy.Period,
		"trustedIps": tokenIPs, "clientSecretTrustedIps": secretIPs,
		"lockoutEnabled": r.Lockout.Enabled, "lockoutThreshold": r.Lockout.Threshold,
		"lockoutDuration": r.Lockout.DurationSeconds, "lockoutCounterReset": r.Lockout.CounterResetSeconds,
	}, nil
}

func (s *universalAuthPostgres) Insert(ctx context.Context, universalAuth *models.UniversalAuth) (*models.UniversalAuth, error) {
	args, err := universalAuthArgs(universalAuth.Record())
	if err != nil {
		return nil, authMethodErr("universalAuth.Insert", err)
	}
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO identity_universal_auths (id, "identityId", "clientId", "accessTokenTTL", "accessTokenMaxTTL", "accessTokenNumUsesLimit",
			"accessTokenPeriod", "accessTokenTrustedIps", "clientSecretTrustedIps", "lockoutEnabled", "lockoutThreshold", "lockoutDurationSeconds",
			"lockoutCounterResetSeconds")
		VALUES (@id, @identityId, @clientId, @ttl, @maxTTL, @numUsesLimit, @period, @trustedIps, @clientSecretTrustedIps, @lockoutEnabled,
			@lockoutThreshold, @lockoutDuration, @lockoutCounterReset)
		RETURNING `+universalAuthColumns, args)
	if err != nil {
		return nil, authMethodErr("universalAuth.Insert", err)
	}
	return collectUniversalAuth(rows, "universalAuth.Insert")
}

func (s *universalAuthPostgres) Update(ctx context.Context, universalAuth *models.UniversalAuth) (*models.UniversalAuth, error) {
	r := universalAuth.Record()
	if r.Version == "" {
		return nil, errutil.InternalServer("IdentityUniversalAuth was saved without being read from its store")
	}
	args, err := universalAuthArgs(r)
	if err != nil {
		return nil, authMethodErr("universalAuth.Update", err)
	}
	db := s.conn.Writer()
	rows, err := db.Query(ctx, `
		UPDATE identity_universal_auths SET "clientId" = @clientId, "accessTokenTTL" = @ttl, "accessTokenMaxTTL" = @maxTTL,
			"accessTokenNumUsesLimit" = @numUsesLimit, "accessTokenPeriod" = @period, "accessTokenTrustedIps" = @trustedIps,
			"clientSecretTrustedIps" = @clientSecretTrustedIps, "lockoutEnabled" = @lockoutEnabled, "lockoutThreshold" = @lockoutThreshold,
			"lockoutDurationSeconds" = @lockoutDuration, "lockoutCounterResetSeconds" = @lockoutCounterReset
		WHERE id = @id AND xmin::text = @version
		RETURNING `+universalAuthColumns, args)
	if err != nil {
		return nil, authMethodErr("universalAuth.Update", err)
	}
	stored, err := collectUniversalAuth(rows, "universalAuth.Update")
	if err != nil {
		return nil, err
	}
	if stored == nil {
		return nil, savedOverStaleOrGone(ctx, db, "identity_universal_auths", r.ID)
	}
	return stored, nil
}

func (s *universalAuthPostgres) DeleteByIdentityID(ctx context.Context, identityID string) (*models.UniversalAuth, error) {
	if !isUUID(identityID) {
		return nil, nil
	}
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM identity_universal_auths WHERE "identityId" = @identityId RETURNING `+universalAuthColumns,
		pgx.NamedArgs{"identityId": identityID})
	if err != nil {
		return nil, authMethodErr("universalAuth.DeleteByIdentityID", err)
	}
	return collectUniversalAuth(rows, "universalAuth.DeleteByIdentityID")
}

func (s *universalAuthPostgres) FindTrustedIPs(ctx context.Context, identityID string) ([]iputil.TrustedIP, bool, error) {
	return findTrustedIPs(ctx, s.conn, "identity_universal_auths", identityID)
}
