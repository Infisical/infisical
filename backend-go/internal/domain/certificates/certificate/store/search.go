package store

import (
	"context"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

// MetadataFilter matches certificates that have the key, and the value when one is given.
type MetadataFilter struct {
	Key   string
	Value *string
}

// SortColumn is a column the inventory can be ordered by.
type SortColumn string

const (
	SortNotAfter     SortColumn = "notAfter"
	SortNotBefore    SortColumn = "notBefore"
	SortCreatedAt    SortColumn = "createdAt"
	SortCommonName   SortColumn = "commonName"
	SortSerialNumber SortColumn = "serialNumber"
	SortKeyAlgorithm SortColumn = "keyAlgorithm"
	SortStatus       SortColumn = "status"
)

// SearchQuery selects certificates of one project. Empty fields add no condition. Without a status
// filter deleted certificates are left out. Permission holds the row conditions of the actor's read rules.
type SearchQuery struct {
	ProjectID            string
	Search               string
	SearchFriendlyName   bool
	CommonName           string
	Statuses             []models.Status
	ProfileIDs           []uuid.UUID
	CaIDs                []uuid.UUID
	ApplicationIDs       []uuid.UUID
	EnrollmentTypes      []string
	Sources              []string
	Metadata             []MetadataFilter
	KeyAlgorithms        []string
	ExcludeKeyAlgorithms []string
	KeySizes             []int
	SignatureAlgorithm   string
	ExtendedKeyUsage     string
	CreatedFrom          *time.Time
	CreatedTo            *time.Time
	NotBeforeFrom        *time.Time
	NotBeforeTo          *time.Time
	NotAfterFrom         *time.Time
	NotAfterTo           *time.Time
	Permission           sqlfilter.PermissionRules
	// StatusAt is the moment expired, renewed and active are decided at.
	StatusAt time.Time

	Offset     int
	Limit      int
	SortBy     SortColumn
	Descending bool
}

// currentStatusSQL gives each row the status models.Certificate.CurrentStatus gives it.
const currentStatusSQL = `CASE
	WHEN c."deletedAt" IS NOT NULL THEN 'deleted'
	WHEN c.status = 'revoked' THEN 'revoked'
	WHEN c."notAfter" <= @statusAt THEN 'expired'
	WHEN c."renewedByCertificateId" IS NOT NULL THEN 'renewed'
	ELSE 'active'
END`

// enrollmentTypeSQL mirrors the enrollment type detailsQuery selects: the originating request's, else
// the profile's, else api for a certificate Infisical issued.
const enrollmentTypeSQL = `COALESCE(
	(SELECT originating."enrollmentType" FROM certificate_requests originating
		WHERE originating."certificateId" = c.id AND originating."createdAt" <= @latestCreatedAt
		ORDER BY originating."createdAt" ASC LIMIT 1),
	p."enrollmentType",
	CASE WHEN c."caId" IS NULL AND c.source IN ('imported', 'discovered') THEN NULL ELSE 'api' END)`

func statusCondition(args *sqlfilter.Args, status models.Status) string {
	switch status {
	case models.StatusDeleted:
		return `c."deletedAt" IS NOT NULL`
	case models.StatusActive:
		return `(c."notAfter" > @statusAt AND c.status != 'revoked' AND c."renewedByCertificateId" IS NULL AND c."deletedAt" IS NULL)`
	case models.StatusRenewed:
		return `(c."notAfter" > @statusAt AND c.status != 'revoked' AND c."renewedByCertificateId" IS NOT NULL AND c."deletedAt" IS NULL)`
	case models.StatusExpired:
		return `(c."notAfter" <= @statusAt AND c.status != 'revoked' AND c."deletedAt" IS NULL)`
	default:
		return `(c.status = ` + args.Bind(string(status)) + ` AND c."deletedAt" IS NULL)`
	}
}

func (q SearchQuery) where(args *sqlfilter.Args) string {
	conds := []string{`c."projectId" = @projectId`}
	add := func(cond string) { conds = append(conds, cond) }
	like := func(v string) string { return args.Bind("%" + sqlfilter.EscapeLike(v) + "%") }

	if q.CommonName != "" {
		add(`c."commonName" LIKE ` + like(q.CommonName))
	}
	if q.Search != "" {
		pattern := like(q.Search)
		alts := []string{`c."commonName" LIKE ` + pattern, `c."altNames" LIKE ` + pattern, `c."serialNumber" LIKE ` + pattern}
		if q.SearchFriendlyName {
			alts = append(alts, `c."friendlyName" LIKE `+pattern)
		}
		if id, err := uuid.Parse(q.Search); err == nil && id.Version() == 4 {
			alts = append(alts, `c.id = `+args.Bind(id))
		}
		add("(" + strings.Join(alts, " OR ") + ")")
	}
	if len(q.Statuses) == 0 {
		add(`c."deletedAt" IS NULL`)
	} else {
		alts := make([]string, len(q.Statuses))
		for i, s := range q.Statuses {
			alts[i] = statusCondition(args, s)
		}
		add("(" + strings.Join(alts, " OR ") + ")")
	}
	if q.CreatedFrom != nil {
		add(`c."createdAt" >= ` + args.Bind(*q.CreatedFrom))
	}
	if q.CreatedTo != nil {
		add(`c."createdAt" <= ` + args.Bind(*q.CreatedTo))
	}
	if q.ProfileIDs != nil {
		add(`c."profileId" = ANY(` + args.Bind(q.ProfileIDs) + `)`)
	}
	for _, m := range q.Metadata {
		cond := `EXISTS (SELECT 1 FROM resource_metadata rm WHERE rm."certificateId" = c.id AND rm.key = ` + args.Bind(m.Key)
		if m.Value != nil {
			cond += ` AND rm.value = ` + args.Bind(*m.Value)
		}
		add(cond + ")")
	}
	if q.ExtendedKeyUsage != "" {
		add(`c."extendedKeyUsages" @> ARRAY[` + args.Bind(models.StoredExtendedKeyUsage(q.ExtendedKeyUsage)) + `]::text[]`)
	}
	if q.KeyAlgorithms != nil {
		add(`c."keyAlgorithm" = ANY(` + args.Bind(q.KeyAlgorithms) + `)`)
	}
	if len(q.ExcludeKeyAlgorithms) > 0 {
		add(`(NOT c."keyAlgorithm" = ANY(` + args.Bind(q.ExcludeKeyAlgorithms) + `) OR c."keyAlgorithm" IS NULL)`)
	}
	if q.SignatureAlgorithm != "" {
		add(`c."signatureAlgorithm" = ` + args.Bind(q.SignatureAlgorithm))
	}
	if len(q.KeySizes) > 0 {
		add(`c."keyAlgorithm" = ANY(` + args.Bind(models.KeyAlgorithmsForSizes(q.KeySizes)) + `)`)
	}
	if q.CaIDs != nil {
		add(`c."caId" = ANY(` + args.Bind(q.CaIDs) + `)`)
	}
	if len(q.EnrollmentTypes) > 0 {
		add(enrollmentTypeSQL + ` = ANY(` + args.Bind(q.EnrollmentTypes) + `)`)
	}
	if len(q.Sources) > 0 {
		var alts []string
		var others []string
		for _, s := range q.Sources {
			if s == "issued" {
				alts = append(alts, `c.source = 'issued'`, `c.source IS NULL`)
			} else {
				others = append(others, s)
			}
		}
		if len(others) > 0 {
			alts = append([]string{`c.source = ANY(` + args.Bind(others) + `)`}, alts...)
		}
		add("(" + strings.Join(alts, " OR ") + ")")
	}
	for _, r := range []struct {
		col string
		op  string
		at  *time.Time
	}{
		{`c."notAfter"`, ">=", q.NotAfterFrom}, {`c."notAfter"`, "<=", q.NotAfterTo},
		{`c."notBefore"`, ">=", q.NotBeforeFrom}, {`c."notBefore"`, "<=", q.NotBeforeTo},
	} {
		if r.at != nil {
			add(r.col + " " + r.op + " " + args.Bind(*r.at))
		}
	}
	if len(q.ApplicationIDs) > 0 {
		add(`c."applicationId" = ANY(` + args.Bind(q.ApplicationIDs) + `)`)
	}
	if perm := q.Permission.Where(args, "c"); perm != "" {
		add(perm)
	}
	return " WHERE " + strings.Join(conds, " AND ")
}

func (q SearchQuery) orderBy() string {
	dir := " ASC"
	if q.Descending {
		dir = " DESC"
	}
	sortBy := q.SortBy
	if sortBy == "" {
		sortBy = SortNotAfter
	}
	first := `c.` + sqlfilter.Column(string(sortBy))
	if sortBy == SortStatus {
		first = currentStatusSQL
	}
	// Sort columns are not unique, so without the id tiebreaker offset paging can repeat or skip rows.
	return " ORDER BY " + first + dir + ", c.id" + dir
}

func (q SearchQuery) args() *sqlfilter.Args {
	return sqlfilter.NewArgs(pgx.NamedArgs{
		"projectId": q.ProjectID, "statusAt": q.StatusAt, "latestCreatedAt": latestOriginatingRequestCreatedAt(),
	})
}

func (s *postgres) Search(ctx context.Context, q SearchQuery) ([]*models.Details, error) {
	args := q.args()
	sql := detailsQuery + q.where(args) + q.orderBy()
	if q.Offset > 0 {
		sql += " OFFSET " + args.Bind(q.Offset)
	}
	if q.Limit > 0 {
		sql += " LIMIT " + args.Bind(q.Limit)
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args.Named())
	if err != nil {
		return nil, dbErr("Search", err)
	}
	defer rows.Close()
	out := []*models.Details{}
	for rows.Next() {
		d, err := scanDetails(rows)
		if err != nil {
			return nil, dbErr("Search", err)
		}
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("Search", err)
	}
	return out, nil
}

func (s *postgres) Count(ctx context.Context, q SearchQuery) (int, error) {
	args := q.args()
	var n int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT count(*) FROM certificates c LEFT JOIN pki_certificate_profiles p ON p.id = c."profileId"`+q.where(args),
		args.Named()).Scan(&n)
	if err != nil {
		return 0, dbErr("Count", err)
	}
	return n, nil
}
