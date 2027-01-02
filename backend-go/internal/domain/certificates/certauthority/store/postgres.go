package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/crypto/hashing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the certificate_authorit* tables.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to access certificate authorities").WithErrf("%s: %w", op, err)
}

const caSelect = `SELECT ca.id, ca."createdAt", ca."updatedAt", ca."projectId", ca.status, ca."enableDirectIssuance",
	ca.name, ca."hasDeleteProtection",
	ica.id AS "internalId", ica."parentCaId", ica.type AS "internalType", ica."friendlyName", ica.organization, ica.ou,
	ica.country, ica.province, ica.locality, ica."commonName", ica.dn, ica."serialNumber", ica."maxPathLength",
	ica."keyAlgorithm", ica."notBefore", ica."notAfter", ica."activeCaCertId", ica."crlDistributionPointUrls",
	ica."disableManagedCrlDistributionPointUrl", ica."isOcspEnabled", ica."ocspGeneration", ica."crlValidityDays",
	eca.id AS "externalId", eca.type AS "externalType", eca."appConnectionId", eca."dnsAppConnectionId",
	eca.configuration::text AS configuration, eca.credentials
	FROM certificate_authorities ca
	LEFT JOIN internal_certificate_authorities ica ON ica."caId" = ca.id
	LEFT JOIN external_certificate_authorities eca ON eca."caId" = ca.id`

type caRow struct {
	ID                   uuid.UUID `db:"id"`
	CreatedAt            time.Time `db:"createdAt"`
	UpdatedAt            time.Time `db:"updatedAt"`
	ProjectID            string    `db:"projectId"`
	Status               string    `db:"status"`
	EnableDirectIssuance bool      `db:"enableDirectIssuance"`
	Name                 string    `db:"name"`
	HasDeleteProtection  bool      `db:"hasDeleteProtection"`

	InternalID            *uuid.UUID `db:"internalId"`
	ParentCaID            *uuid.UUID `db:"parentCaId"`
	InternalType          *string    `db:"internalType"`
	FriendlyName          *string    `db:"friendlyName"`
	Organization          *string    `db:"organization"`
	OU                    *string    `db:"ou"`
	Country               *string    `db:"country"`
	Province              *string    `db:"province"`
	Locality              *string    `db:"locality"`
	CommonName            *string    `db:"commonName"`
	DN                    *string    `db:"dn"`
	SerialNumber          *string    `db:"serialNumber"`
	MaxPathLength         *int       `db:"maxPathLength"`
	KeyAlgorithm          *string    `db:"keyAlgorithm"`
	NotBefore             *time.Time `db:"notBefore"`
	NotAfter              *time.Time `db:"notAfter"`
	ActiveCaCertID        *uuid.UUID `db:"activeCaCertId"`
	CrlDistributionPoints []string   `db:"crlDistributionPointUrls"`
	DisableManagedCrlURL  *bool      `db:"disableManagedCrlDistributionPointUrl"`
	IsOcspEnabled         *bool      `db:"isOcspEnabled"`
	OcspGeneration        *int64     `db:"ocspGeneration"`
	CrlValidityDays       *int       `db:"crlValidityDays"`
	ExternalID            *uuid.UUID `db:"externalId"`
	ExternalType          *string    `db:"externalType"`
	AppConnectionID       *uuid.UUID `db:"appConnectionId"`
	DNSAppConnectionID    *uuid.UUID `db:"dnsAppConnectionId"`
	Configuration         *string    `db:"configuration"`
	Credentials           []byte     `db:"credentials"`
}

func deref[T any](p *T) T {
	var zero T
	if p == nil {
		return zero
	}
	return *p
}

func (r *caRow) model() *models.CA {
	rec := models.Record{
		ID: r.ID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, ProjectID: r.ProjectID, Status: models.Status(r.Status),
		EnableDirectIssuance: r.EnableDirectIssuance, Name: r.Name, HasDeleteProtection: r.HasDeleteProtection,
	}
	if r.InternalID != nil {
		crlDays := models.DefaultCrlValidityDays
		if r.CrlValidityDays != nil {
			crlDays = *r.CrlValidityDays
		}
		urls := r.CrlDistributionPoints
		if urls == nil {
			urls = []string{}
		}
		rec.Internal = &models.Internal{
			ID: *r.InternalID, ParentCaID: r.ParentCaID, Type: models.InternalType(deref(r.InternalType)),
			FriendlyName: deref(r.FriendlyName), Organization: deref(r.Organization), OU: deref(r.OU),
			Country: deref(r.Country), Province: deref(r.Province), Locality: deref(r.Locality),
			CommonName: deref(r.CommonName), DN: deref(r.DN), SerialNumber: r.SerialNumber, MaxPathLength: r.MaxPathLength,
			KeyAlgorithm: deref(r.KeyAlgorithm), NotBefore: r.NotBefore, NotAfter: r.NotAfter, ActiveCaCertID: r.ActiveCaCertID,
			CrlDistributionPointUrls: urls, DisableManagedCrlDistributionPointUrl: deref(r.DisableManagedCrlURL),
			IsOcspEnabled: deref(r.IsOcspEnabled), OcspGeneration: deref(r.OcspGeneration), CrlValidityDays: crlDays,
		}
	}
	if r.ExternalID != nil {
		var cfg []byte
		if r.Configuration != nil {
			cfg = []byte(*r.Configuration)
		}
		rec.External = &models.External{
			ID: *r.ExternalID, Type: models.Type(deref(r.ExternalType)), AppConnectionID: r.AppConnectionID,
			DNSAppConnectionID: r.DNSAppConnectionID, Configuration: cfg, Credentials: r.Credentials,
		}
	}
	return models.Restore(rec)
}

func (s *postgres) queryCAs(ctx context.Context, q pgxQuerier, op, where string, args pgx.NamedArgs) ([]*models.CA, error) {
	rows, err := q.Query(ctx, caSelect+" "+where, args)
	if err != nil {
		return nil, dbErr(op, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[caRow])
	if err != nil {
		return nil, dbErr(op, err)
	}
	out := make([]*models.CA, 0, len(found))
	for i := range found {
		out = append(out, found[i].model())
	}
	return out, nil
}

type pgxQuerier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

func first[T any](items []*T) *T {
	if len(items) == 0 {
		return nil
	}
	return items[0]
}

func (s *postgres) FindByID(ctx context.Context, from pgtx.ReadFrom, id uuid.UUID) (*models.CA, error) {
	cas, err := s.queryCAs(ctx, s.conn.Reader(from), "certauthority.FindByID", `WHERE ca.id = @id`, pgx.NamedArgs{"id": id})
	return first(cas), err
}

func (s *postgres) FindByName(ctx context.Context, projectID, name string) (*models.CA, error) {
	cas, err := s.queryCAs(ctx, s.conn.Reader(pgtx.Replica), "certauthority.FindByName",
		`WHERE ca."projectId" = @projectId AND ca.name = @name`, pgx.NamedArgs{"projectId": projectID, "name": name})
	return first(cas), err
}

func (s *postgres) ListByProject(ctx context.Context, projectID string, caType *models.Type) ([]*models.CA, error) {
	where := `WHERE ca."projectId" = @projectId`
	args := pgx.NamedArgs{"projectId": projectID}
	if caType != nil {
		if *caType == models.TypeInternal {
			where += ` AND ica.id IS NOT NULL`
		} else {
			where += ` AND eca.type = @type`
			args["type"] = string(*caType)
		}
	}
	return s.queryCAs(ctx, s.conn.Reader(pgtx.Replica), "certauthority.ListByProject", where+` ORDER BY ca."createdAt" ASC, ca.id ASC`, args)
}

func (s *postgres) CountInOrgTree(ctx context.Context, orgID *uuid.UUID, internalOnly bool) (int, error) {
	join := ""
	if internalOnly {
		join = `JOIN internal_certificate_authorities ica ON ica."caId" = ca.id`
	}
	var n int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		WITH root AS (SELECT COALESCE("rootOrgId", id) AS id FROM organizations WHERE id = @orgId)
		SELECT count(*) FROM certificate_authorities ca `+join+`
		JOIN projects p ON p.id = ca."projectId"
		WHERE p."deleteAfter" IS NULL
		AND (@orgId::uuid IS NULL OR p."orgId" IN
			(SELECT o.id FROM organizations o, root WHERE o.id = root.id OR o."rootOrgId" = root.id))`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&n)
	if err != nil {
		return 0, dbErr("certauthority.CountInOrgTree", err)
	}
	return n, nil
}

func (s *postgres) Create(ctx context.Context, ca *models.CA) (*models.CA, error) {
	rec := ca.Record()
	w := s.conn.Writer()
	var id uuid.UUID
	err := w.QueryRow(ctx, `
		INSERT INTO certificate_authorities ("projectId", status, "enableDirectIssuance", name, "hasDeleteProtection")
		VALUES (@projectId, @status, @enableDirectIssuance, @name, @hasDeleteProtection) RETURNING id`,
		pgx.NamedArgs{
			"projectId": rec.ProjectID, "status": string(rec.Status), "enableDirectIssuance": rec.EnableDirectIssuance,
			"name": rec.Name, "hasDeleteProtection": rec.HasDeleteProtection,
		}).Scan(&id)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return nil, ErrDuplicateName
	}
	if err != nil {
		return nil, dbErr("certauthority.Create", err)
	}
	if in := rec.Internal; in != nil {
		_, err = w.Exec(ctx, `
			INSERT INTO internal_certificate_authorities ("caId", "parentCaId", type, "friendlyName", organization, ou,
				country, province, locality, "commonName", dn, "serialNumber", "maxPathLength", "keyAlgorithm", "notBefore",
				"notAfter", "activeCaCertId", "crlDistributionPointUrls", "disableManagedCrlDistributionPointUrl",
				"isOcspEnabled", "crlValidityDays")
			VALUES (@caId, @parentCaId, @type, @friendlyName, @organization, @ou, @country, @province, @locality,
				@commonName, @dn, @serialNumber, @maxPathLength, @keyAlgorithm, @notBefore, @notAfter, @activeCaCertId,
				@crlUrls, @disableManaged, @isOcspEnabled, @crlValidityDays)`, internalArgs(id, in))
		if err != nil {
			return nil, dbErr("certauthority.Create", err)
		}
	}
	return s.FindByID(ctx, pgtx.Primary, id)
}

func internalArgs(caID uuid.UUID, in *models.Internal) pgx.NamedArgs {
	return pgx.NamedArgs{
		"caId": caID, "parentCaId": in.ParentCaID, "type": string(in.Type), "friendlyName": in.FriendlyName,
		"organization": in.Organization, "ou": in.OU, "country": in.Country, "province": in.Province,
		"locality": in.Locality, "commonName": in.CommonName, "dn": in.DN, "serialNumber": in.SerialNumber,
		"maxPathLength": in.MaxPathLength, "keyAlgorithm": in.KeyAlgorithm, "notBefore": in.NotBefore,
		"notAfter": in.NotAfter, "activeCaCertId": in.ActiveCaCertID, "crlUrls": in.CrlDistributionPointUrls,
		"disableManaged": in.DisableManagedCrlDistributionPointUrl, "isOcspEnabled": in.IsOcspEnabled,
		"crlValidityDays": in.CrlValidityDays,
	}
}

func (s *postgres) Save(ctx context.Context, ca *models.CA) (*models.CA, error) {
	rec := ca.Record()
	w := s.conn.Writer()
	_, err := w.Exec(ctx, `
		UPDATE certificate_authorities SET status = @status, name = @name, "hasDeleteProtection" = @hasDeleteProtection,
			"enableDirectIssuance" = @enableDirectIssuance, "updatedAt" = now()
		WHERE id = @id`, pgx.NamedArgs{
		"id": rec.ID, "status": string(rec.Status), "name": rec.Name, "hasDeleteProtection": rec.HasDeleteProtection,
		"enableDirectIssuance": rec.EnableDirectIssuance,
	})
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return nil, ErrDuplicateName
	}
	if err != nil {
		return nil, dbErr("certauthority.Save", err)
	}
	if in := rec.Internal; in != nil {
		if _, err := w.Exec(ctx, `
			UPDATE internal_certificate_authorities SET "parentCaId" = @parentCaId, type = @type,
				"friendlyName" = @friendlyName, organization = @organization, ou = @ou, country = @country,
				province = @province, locality = @locality, "commonName" = @commonName, dn = @dn,
				"serialNumber" = @serialNumber, "maxPathLength" = @maxPathLength, "keyAlgorithm" = @keyAlgorithm,
				"notBefore" = @notBefore, "notAfter" = @notAfter, "activeCaCertId" = @activeCaCertId,
				"crlDistributionPointUrls" = @crlUrls, "disableManagedCrlDistributionPointUrl" = @disableManaged,
				"isOcspEnabled" = @isOcspEnabled, "crlValidityDays" = @crlValidityDays
			WHERE "caId" = @caId`, internalArgs(rec.ID, in)); err != nil {
			return nil, dbErr("certauthority.Save", err)
		}
	}
	return s.FindByID(ctx, pgtx.Primary, rec.ID)
}

func (s *postgres) LockProjectDeletes(ctx context.Context, projectID string) error {
	if _, err := s.conn.Writer().Exec(ctx, `SELECT pg_advisory_xact_lock(@id)`,
		pgx.NamedArgs{"id": hashing.PgAdvisoryLockHashText("delete-certificate-authority:" + projectID)}); err != nil {
		return dbErr("certauthority.LockProjectDeletes", err)
	}
	return nil
}

func (s *postgres) DeleteUnprotected(ctx context.Context, id uuid.UUID) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx,
		`DELETE FROM certificate_authorities WHERE id = @id AND "hasDeleteProtection" = false`, pgx.NamedArgs{"id": id})
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23503" {
		if pgErr.ConstraintName == "pki_certificate_profiles_caid_foreign" {
			return false, ErrReferencedByProfile
		}
		return false, ErrReferenced
	}
	if err != nil {
		return false, dbErr("certauthority.DeleteUnprotected", err)
	}
	return tag.RowsAffected() > 0, nil
}
