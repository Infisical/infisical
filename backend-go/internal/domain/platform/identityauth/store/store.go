// Package store reads and writes the auth method config tables (identity_*_auths).
// Spec: backend/src/domains/platform/machine-identities/ce/data-access/auth-method-store.ts.
//
// Every table shares the identity, the token policy columns and the same four operations. An
// update lands only on the row version the config was read at (Postgres xmin), so two admins
// saving at once cannot silently overwrite each other.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/iputil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func errStale() error {
	return errutil.Conflict("The identity's authentication settings was changed by another request while this one was in progress. Try again.")
}

func errGone() error {
	return errutil.NotFound("The identity's auth method was deleted by another request while this one was in progress.")
}

// baseColumns are the columns every config table has. Tables without accessTokenPeriod select 0.
const (
	baseColumns         = `id, "identityId", "accessTokenTTL", "accessTokenMaxTTL", "accessTokenNumUsesLimit", "accessTokenPeriod", "accessTokenTrustedIps", "createdAt", "updatedAt", xmin::text AS version`
	baseColumnsNoPeriod = `id, "identityId", "accessTokenTTL", "accessTokenMaxTTL", "accessTokenNumUsesLimit", 0::bigint AS "accessTokenPeriod", "accessTokenTrustedIps", "createdAt", "updatedAt", xmin::text AS version`
)

type baseRow struct {
	ID           uuid.UUID       `db:"id"`
	IdentityID   uuid.UUID       `db:"identityId"`
	TTL          int64           `db:"accessTokenTTL"`
	MaxTTL       int64           `db:"accessTokenMaxTTL"`
	NumUsesLimit int64           `db:"accessTokenNumUsesLimit"`
	Period       int64           `db:"accessTokenPeriod"`
	TrustedIPs   json.RawMessage `db:"accessTokenTrustedIps"`
	CreatedAt    time.Time       `db:"createdAt"`
	UpdatedAt    time.Time       `db:"updatedAt"`
	Version      string          `db:"version"`
}

func (r *baseRow) record() (mi.AuthMethodConfigRecord, error) {
	ips := []iputil.TrustedIP{}
	if len(r.TrustedIPs) > 0 && string(r.TrustedIPs) != "null" {
		if err := json.Unmarshal(r.TrustedIPs, &ips); err != nil {
			return mi.AuthMethodConfigRecord{}, err
		}
	}
	return mi.AuthMethodConfigRecord{
		ID: r.ID.String(), IdentityID: r.IdentityID.String(), CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, Version: r.Version,
		Policy: mi.AccessTokenPolicyRecord{TTL: r.TTL, MaxTTL: r.MaxTTL, NumUsesLimit: r.NumUsesLimit, Period: r.Period, TrustedIPs: ips},
	}, nil
}

// baseArgs are the named arguments of the shared columns.
func baseArgs(rec *mi.AuthMethodConfigRecord) (pgx.NamedArgs, error) {
	ips := rec.Policy.TrustedIPs
	if ips == nil {
		ips = []iputil.TrustedIP{}
	}
	encoded, err := json.Marshal(ips)
	if err != nil {
		return nil, err
	}
	return pgx.NamedArgs{
		"id": rec.ID, "identityId": rec.IdentityID, "version": rec.Version,
		"accessTokenTTL": rec.Policy.TTL, "accessTokenMaxTTL": rec.Policy.MaxTTL,
		"accessTokenNumUsesLimit": rec.Policy.NumUsesLimit, "accessTokenPeriod": rec.Policy.Period,
		"accessTokenTrustedIps": string(encoded),
	}, nil
}

// table is one config table: its name, the label its errors carry, and how a row becomes a model.
type table[Row any, Model any] struct {
	conn    pgtx.Conn
	name    string
	label   string
	columns string
	model   func(*Row) (*Model, error)
}

func (t *table[Row, Model]) dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query %s", t.label).WithErrf("%s.%s: %w", t.label, op, err)
}

func (t *table[Row, Model]) one(rows pgx.Rows, queryErr error, op string) (*Model, error) {
	if queryErr != nil {
		return nil, t.dbErr(op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[Row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see package doc
	}
	if err != nil {
		return nil, t.dbErr(op, err)
	}
	m, err := t.model(&r)
	if err != nil {
		return nil, t.dbErr(op, err)
	}
	return m, nil
}

func (t *table[Row, Model]) findByIdentityID(ctx context.Context, identityID string, from pgtx.ReadFrom) (*Model, error) {
	id, err := uuid.Parse(identityID)
	if err != nil {
		return nil, nil //nolint:nilnil,nilerr // an id that is not a UUID names no row
	}
	rows, err := t.conn.Reader(from).Query(ctx,
		`SELECT `+t.columns+` FROM `+t.name+` WHERE "identityId" = @identityId LIMIT 1`, pgx.NamedArgs{"identityId": id})
	return t.one(rows, err, "FindByIdentityID")
}

func (t *table[Row, Model]) insert(ctx context.Context, insertColumns, values string, args pgx.NamedArgs) (*Model, error) {
	rows, err := t.conn.Writer().Query(ctx,
		`INSERT INTO `+t.name+` (`+insertColumns+`) VALUES (`+values+`) RETURNING `+t.columns, args)
	return t.one(rows, err, "Insert")
}

// update writes set on the row only if it is still at the version it was read at.
func (t *table[Row, Model]) update(ctx context.Context, set string, args pgx.NamedArgs) (*Model, error) {
	if args["version"] == "" {
		return nil, errutil.InternalServer("Failed to save %s", t.label).WithErrf("%s was saved without being read from its store", t.label)
	}
	rows, err := t.conn.Writer().Query(ctx,
		`UPDATE `+t.name+` SET `+set+`, "updatedAt" = NOW() WHERE id = @id AND xmin::text = @version RETURNING `+t.columns, args)
	updated, err := t.one(rows, err, "Update")
	if err != nil || updated != nil {
		return updated, err
	}
	var exists bool
	if err := t.conn.Writer().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM `+t.name+` WHERE id = @id)`, args).Scan(&exists); err != nil {
		return nil, t.dbErr("Update", err)
	}
	if !exists {
		return nil, errGone()
	}
	return nil, errStale()
}

func (t *table[Row, Model]) deleteByIdentityID(ctx context.Context, identityID string) (*Model, error) {
	id, err := uuid.Parse(identityID)
	if err != nil {
		return nil, nil //nolint:nilnil,nilerr // an id that is not a UUID names no row
	}
	rows, err := t.conn.Writer().Query(ctx,
		`DELETE FROM `+t.name+` WHERE "identityId" = @identityId RETURNING `+t.columns, pgx.NamedArgs{"identityId": id})
	return t.one(rows, err, "DeleteByIdentityID")
}

// Store is one auth method's config table. Lookups return (nil, nil) when the identity does not
// have the method; Update returns a 409 when the config changed since it was read and a 404 when
// it was deleted.
type Store[Model any] interface {
	FindByIdentityID(ctx context.Context, identityID string, from pgtx.ReadFrom) (*Model, error)
	Insert(ctx context.Context, auth *Model) (*Model, error)
	Update(ctx context.Context, auth *Model) (*Model, error)
	DeleteByIdentityID(ctx context.Context, identityID string) (*Model, error)
}

// methodStore is a Store over a table: own lists the method's columns beside the shared ones, and
// args gives the shared record and the values of the own columns, keyed by column name.
type methodStore[Row any, Model any] struct {
	t        table[Row, Model]
	own      []string
	noPeriod bool
	args     func(*Model) (mi.AuthMethodConfigRecord, map[string]any)
}

func (s *methodStore[Row, Model]) namedArgs(auth *Model) (pgx.NamedArgs, error) {
	base, own := s.args(auth)
	args, err := baseArgs(&base)
	if err != nil {
		return nil, err
	}
	for column, value := range own {
		args[column] = value
	}
	return args, nil
}

func (s *methodStore[Row, Model]) FindByIdentityID(ctx context.Context, identityID string, from pgtx.ReadFrom) (*Model, error) {
	return s.t.findByIdentityID(ctx, identityID, from)
}

func (s *methodStore[Row, Model]) Insert(ctx context.Context, auth *Model) (*Model, error) {
	args, err := s.namedArgs(auth)
	if err != nil {
		return nil, s.t.dbErr("Insert", err)
	}
	columns, values := policyInsertColumns, policyInsertValues
	if s.noPeriod {
		columns, values = policyInsertColumnsNoPeriod, policyInsertValuesNoPeriod
	}
	for _, column := range s.own {
		columns += `, "` + column + `"`
		values += `, @` + column
	}
	return s.t.insert(ctx, columns, values, args)
}

func (s *methodStore[Row, Model]) Update(ctx context.Context, auth *Model) (*Model, error) {
	args, err := s.namedArgs(auth)
	if err != nil {
		return nil, s.t.dbErr("Update", err)
	}
	set := policySet
	if s.noPeriod {
		set = policySetNoPeriod
	}
	for _, column := range s.own {
		set += `, "` + column + `" = @` + column
	}
	return s.t.update(ctx, set, args)
}

func (s *methodStore[Row, Model]) DeleteByIdentityID(ctx context.Context, identityID string) (*Model, error) {
	return s.t.deleteByIdentityID(ctx, identityID)
}

// selectColumns is the shared columns followed by the method's own.
func selectColumns(base string, own []string) string {
	for _, column := range own {
		base += `, "` + column + `"`
	}
	return base
}

// policySet is the SET clause of the shared policy columns.
const (
	policySet         = `"accessTokenTTL" = @accessTokenTTL, "accessTokenMaxTTL" = @accessTokenMaxTTL, "accessTokenNumUsesLimit" = @accessTokenNumUsesLimit, "accessTokenPeriod" = @accessTokenPeriod, "accessTokenTrustedIps" = @accessTokenTrustedIps::jsonb`
	policySetNoPeriod = `"accessTokenTTL" = @accessTokenTTL, "accessTokenMaxTTL" = @accessTokenMaxTTL, "accessTokenNumUsesLimit" = @accessTokenNumUsesLimit, "accessTokenTrustedIps" = @accessTokenTrustedIps::jsonb`

	policyInsertColumns         = `id, "identityId", "accessTokenTTL", "accessTokenMaxTTL", "accessTokenNumUsesLimit", "accessTokenPeriod", "accessTokenTrustedIps"`
	policyInsertValues          = `@id, @identityId, @accessTokenTTL, @accessTokenMaxTTL, @accessTokenNumUsesLimit, @accessTokenPeriod, @accessTokenTrustedIps::jsonb`
	policyInsertColumnsNoPeriod = `id, "identityId", "accessTokenTTL", "accessTokenMaxTTL", "accessTokenNumUsesLimit", "accessTokenTrustedIps"`
	policyInsertValuesNoPeriod  = `@id, @identityId, @accessTokenTTL, @accessTokenMaxTTL, @accessTokenNumUsesLimit, @accessTokenTrustedIps::jsonb`
)
