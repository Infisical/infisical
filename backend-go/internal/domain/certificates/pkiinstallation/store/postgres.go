package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type postgres struct{ conn pgtx.Conn }

// NewPostgres returns the Store backed by pki_certificate_installations and their certificate and discovery links.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to execute db ops").WithErrf("pkiinstallation.%s: %w", op, err)
}

const installationColumns = `i.id, i."projectId", i."locationType", i."locationDetails", i."locationFingerprint", i.name,
	i.type, i.metadata, i."lastSeenAt", i."createdAt", i."updatedAt", i."encryptedCredentials" IS NOT NULL AS "hasKeystorePassword"`

const discoveryNameColumn = `(SELECT d.name FROM pki_discovery_installations di
	JOIN pki_discovery_configs d ON d.id = di."discoveryId"
	WHERE di."installationId" = i.id ORDER BY di."lastScannedAt" DESC LIMIT 1) AS "discoveryName"`

var searchedLocationDetails = []string{"hostname", "ipAddress", "hostIdentifier", "filePath", "clusterName", "namespace", "secretName"}

type installationRow struct {
	ID                  uuid.UUID       `db:"id"`
	ProjectID           string          `db:"projectId"`
	LocationType        string          `db:"locationType"`
	LocationDetails     json.RawMessage `db:"locationDetails"`
	LocationFingerprint string          `db:"locationFingerprint"`
	Name                *string         `db:"name"`
	Type                string          `db:"type"`
	Metadata            json.RawMessage `db:"metadata"`
	LastSeenAt          time.Time       `db:"lastSeenAt"`
	CreatedAt           time.Time       `db:"createdAt"`
	UpdatedAt           time.Time       `db:"updatedAt"`
	HasKeystorePassword bool            `db:"hasKeystorePassword"`
}

func (r installationRow) model() models.Installation {
	return models.Installation{
		ID: r.ID, ProjectID: r.ProjectID, LocationType: r.LocationType, LocationDetails: r.LocationDetails,
		LocationFingerprint: r.LocationFingerprint, Name: r.Name, Type: r.Type, Metadata: r.Metadata,
		LastSeenAt: r.LastSeenAt, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, HasKeystorePassword: r.HasKeystorePassword,
	}
}

func filtered(filter ListFilter, args pgx.NamedArgs) string {
	sql := ` FROM pki_certificate_installations i`
	if filter.DiscoveryID != nil {
		sql += ` JOIN pki_discovery_installations dfi ON dfi."installationId" = i.id AND dfi."discoveryId" = @discoveryId`
		args["discoveryId"] = *filter.DiscoveryID
	}
	if filter.CertificateID != nil {
		sql += ` JOIN pki_certificate_installation_certs cert_filter ON cert_filter."installationId" = i.id
			AND cert_filter."certificateId" = @certificateId`
		args["certificateId"] = *filter.CertificateID
	}
	sql += ` WHERE i."projectId" = @projectId`
	args["projectId"] = filter.ProjectID
	if filter.Search != "" {
		matches := []string{`i.name ILIKE @search`}
		for _, field := range searchedLocationDetails {
			matches = append(matches, `i."locationDetails"->>'`+field+`' ILIKE @search`)
		}
		sql += ` AND (` + strings.Join(matches, " OR ") + `)`
		args["search"] = "%" + sqlfilter.EscapeLike(filter.Search) + "%"
	}
	return sql
}

type listedRow struct {
	installationRow
	CertificatesCount int     `db:"certificatesCount"`
	PrimaryCertName   *string `db:"primaryCertName"`
	DiscoveryName     *string `db:"discoveryName"`
}

func (s *postgres) List(ctx context.Context, filter ListFilter, offset, limit int) ([]*models.Listed, error) {
	args := pgx.NamedArgs{"offset": offset, "limit": limit}
	sql := `SELECT ` + installationColumns + `,
		(SELECT count(*) FROM pki_certificate_installation_certs ic WHERE ic."installationId" = i.id)::int AS "certificatesCount",
		(SELECT c."commonName" FROM pki_certificate_installation_certs ic JOIN certificates c ON c.id = ic."certificateId"
			WHERE ic."installationId" = i.id ORDER BY ic."lastSeenAt" DESC LIMIT 1) AS "primaryCertName",
		` + discoveryNameColumn + filtered(filter, args) + ` ORDER BY i."lastSeenAt" DESC OFFSET @offset LIMIT @limit`
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args)
	if err != nil {
		return nil, dbErr("List", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[listedRow])
	if err != nil {
		return nil, dbErr("List", err)
	}
	out := make([]*models.Listed, 0, len(found))
	for _, r := range found {
		out = append(out, &models.Listed{
			Installation: r.model(), CertificatesCount: r.CertificatesCount, PrimaryCertName: r.PrimaryCertName, DiscoveryName: r.DiscoveryName,
		})
	}
	return out, nil
}

func (s *postgres) Count(ctx context.Context, filter ListFilter) (int, error) {
	args := pgx.NamedArgs{}
	var count int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(*)::int`+filtered(filter, args), args).Scan(&count); err != nil {
		return 0, dbErr("Count", err)
	}
	return count, nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Installation, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+installationColumns+` FROM pki_certificate_installations i WHERE i.id = @id`,
		pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[installationRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	m := row.model()
	return &m, nil
}

type detailRow struct {
	installationRow
	DiscoveryName *string `db:"discoveryName"`
}

type certificateRow struct {
	CertificateID             uuid.UUID  `db:"certificateId"`
	FirstSeenAt               time.Time  `db:"firstSeenAt"`
	LastSeenAt                time.Time  `db:"lastSeenAt"`
	CommonName                *string    `db:"commonName"`
	SerialNumber              *string    `db:"serialNumber"`
	NotBefore                 *time.Time `db:"notBefore"`
	NotAfter                  *time.Time `db:"notAfter"`
	Status                    *string    `db:"status"`
	DeletedAt                 *time.Time `db:"deletedAt"`
	FriendlyName              *string    `db:"friendlyName"`
	FingerprintSha256         *string    `db:"fingerprintSha256"`
	SubjectOrganization       *string    `db:"subjectOrganization"`
	SubjectOrganizationalUnit *string    `db:"subjectOrganizationalUnit"`
	SubjectCountry            *string    `db:"subjectCountry"`
	SubjectState              *string    `db:"subjectState"`
	SubjectLocality           *string    `db:"subjectLocality"`
}

func (s *postgres) FindDetail(ctx context.Context, id uuid.UUID) (*models.Detail, error) {
	q := s.conn.Reader(pgtx.Replica)
	rows, err := q.Query(ctx, `SELECT `+installationColumns+`, `+discoveryNameColumn+` FROM pki_certificate_installations i WHERE i.id = @id`,
		pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr("FindDetail", err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[detailRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("FindDetail", err)
	}
	rows, err = q.Query(ctx, `SELECT ic."certificateId", ic."firstSeenAt", ic."lastSeenAt", c."commonName", c."serialNumber",
		c."notBefore", c."notAfter", c.status, c."deletedAt", c."friendlyName", c."fingerprintSha256", c."subjectOrganization",
		c."subjectOrganizationalUnit", c."subjectCountry", c."subjectState", c."subjectLocality"
		FROM pki_certificate_installation_certs ic JOIN certificates c ON c.id = ic."certificateId"
		WHERE ic."installationId" = @id ORDER BY ic."lastSeenAt" DESC`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr("FindDetail", err)
	}
	certs, err := pgx.CollectRows(rows, pgx.RowToStructByName[certificateRow])
	if err != nil {
		return nil, dbErr("FindDetail", err)
	}
	detail := &models.Detail{Installation: row.model(), DiscoveryName: row.DiscoveryName, Certificates: make([]models.LinkedCertificate, 0, len(certs))}
	for _, c := range certs {
		detail.Certificates = append(detail.Certificates, models.LinkedCertificate(c))
	}
	return detail, nil
}

func (s *postgres) Update(ctx context.Context, id uuid.UUID, update Update) (*models.Installation, error) {
	var sets []string
	args := pgx.NamedArgs{"id": id}
	if update.Name != nil {
		sets = append(sets, `name = @name`)
		args["name"] = *update.Name
	}
	if update.SetCredentials {
		sets = append(sets, `"encryptedCredentials" = @credentials`)
		args["credentials"] = update.Credentials
	}
	if len(sets) == 0 {
		return nil, dbErr("Update", errors.New("empty update"))
	}
	rows, err := s.conn.Writer().Query(ctx, `UPDATE pki_certificate_installations i SET `+strings.Join(sets, ", ")+
		` WHERE i.id = @id RETURNING `+installationColumns, args)
	if err != nil {
		return nil, dbErr("Update", err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[installationRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, errutil.NotFound("Installation with ID '%s' not found", id)
	}
	if err != nil {
		return nil, dbErr("Update", err)
	}
	m := row.model()
	return &m, nil
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM pki_certificate_installations WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("Delete", err)
	}
	return nil
}
