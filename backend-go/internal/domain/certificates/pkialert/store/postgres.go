package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/pkialert/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

// NewPostgres returns the Store backed by the pki_alerts_v2 tables.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const alertColumns = `a.id, a.name, a.description, a."eventType", a."alertBefore", a.filters, a.enabled, a."projectId",
	a."notificationConfig", a."applicationId", a."createdAt", a."updatedAt"`

type alertRow struct {
	ID                 uuid.UUID       `db:"id"`
	Name               string          `db:"name"`
	Description        *string         `db:"description"`
	EventType          string          `db:"eventType"`
	AlertBefore        *string         `db:"alertBefore"`
	Filters            json.RawMessage `db:"filters"`
	Enabled            *bool           `db:"enabled"`
	ProjectID          string          `db:"projectId"`
	NotificationConfig json.RawMessage `db:"notificationConfig"`
	ApplicationID      *uuid.UUID      `db:"applicationId"`
	CreatedAt          time.Time       `db:"createdAt"`
	UpdatedAt          time.Time       `db:"updatedAt"`
}

type alertWithAppRow struct {
	alertRow
	ApplicationName *string `db:"applicationName"`
}

type channelRow struct {
	ID              uuid.UUID       `db:"id"`
	AlertID         uuid.UUID       `db:"alertId"`
	ChannelType     string          `db:"channelType"`
	Config          json.RawMessage `db:"config"`
	Enabled         *bool           `db:"enabled"`
	CreatedAt       time.Time       `db:"createdAt"`
	UpdatedAt       time.Time       `db:"updatedAt"`
	EncryptedConfig []byte          `db:"encryptedConfig"`
}

type historyRow struct {
	AlertID             uuid.UUID `db:"alertId"`
	TriggeredAt         time.Time `db:"triggeredAt"`
	HasNotificationSent *bool     `db:"hasNotificationSent"`
	NotificationError   *string   `db:"notificationError"`
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query PKI alerts").WithErrf("pkialert.%s: %w", op, err)
}

func (r alertRow) record() (models.Record, error) {
	rec := models.Record{
		ID: r.ID, ProjectID: r.ProjectID, ApplicationID: r.ApplicationID, Name: r.Name, Description: r.Description,
		EventType: models.EventType(r.EventType), AlertBefore: r.AlertBefore, Enabled: r.Enabled,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
	filters, err := DecodeFilters(r.Filters)
	if err != nil {
		return rec, err
	}
	rec.Filters = filters
	if len(r.NotificationConfig) > 0 && string(r.NotificationConfig) != "null" {
		var nc struct {
			EnableDailyNotification bool `json:"enableDailyNotification"`
		}
		if err := json.Unmarshal(r.NotificationConfig, &nc); err != nil {
			return rec, err
		}
		rec.NotificationConfig = &models.NotificationConfig{EnableDailyNotification: nc.EnableDailyNotification}
	}
	return rec, nil
}

func (r channelRow) model() models.Channel {
	var plain []byte
	if len(r.Config) > 0 && string(r.Config) != "null" {
		plain = r.Config
	}
	return models.Channel{
		ID: r.ID, AlertID: r.AlertID, Type: models.ChannelType(r.ChannelType), PlainConfig: plain,
		SealedConfig: r.EncryptedConfig, Enabled: r.Enabled == nil || *r.Enabled, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Alert, error) {
	q := s.conn.Reader(pgtx.Replica)
	rows, err := q.Query(ctx, `SELECT `+alertColumns+`, app.name AS "applicationName"
		FROM pki_alerts_v2 a LEFT JOIN pki_applications app ON a."applicationId" = app.id
		WHERE a.id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[alertWithAppRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	rec, err := row.record()
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	rec.ApplicationName = row.ApplicationName
	alerts, err := s.attach(ctx, []models.Record{rec})
	if err != nil {
		return nil, err
	}
	return alerts[0], nil
}

// attach loads the channels and the latest history entry of each alert.
func (s *postgres) attach(ctx context.Context, recs []models.Record) ([]*models.Alert, error) {
	ids := make([]uuid.UUID, len(recs))
	for i, r := range recs {
		ids[i] = r.ID
	}
	q := s.conn.Reader(pgtx.Replica)
	out := make([]*models.Alert, len(recs))
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := q.Query(ctx, `SELECT id, "alertId", "channelType", config, enabled, "createdAt", "updatedAt", "encryptedConfig"
		FROM pki_alert_channels WHERE "alertId" = ANY(@ids)`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, dbErr("attach", err)
	}
	channels, err := pgx.CollectRows(rows, pgx.RowToStructByName[channelRow])
	if err != nil {
		return nil, dbErr("attach", err)
	}
	rows, err = q.Query(ctx, `SELECT DISTINCT ON ("alertId") "alertId", "triggeredAt", "hasNotificationSent", "notificationError"
		FROM pki_alert_history WHERE "alertId" = ANY(@ids) ORDER BY "alertId", "triggeredAt" DESC`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, dbErr("attach", err)
	}
	history, err := pgx.CollectRows(rows, pgx.RowToStructByName[historyRow])
	if err != nil {
		return nil, dbErr("attach", err)
	}
	byAlert := map[uuid.UUID][]models.Channel{}
	for _, c := range channels {
		byAlert[c.AlertID] = append(byAlert[c.AlertID], c.model())
	}
	lastRun := map[uuid.UUID]*models.LastRun{}
	for _, h := range history {
		lastRun[h.AlertID] = &models.LastRun{
			TriggeredAt: h.TriggeredAt, HasNotificationSent: h.HasNotificationSent != nil && *h.HasNotificationSent,
			NotificationError: h.NotificationError,
		}
	}
	for i, rec := range recs {
		rec.Channels = byAlert[rec.ID]
		rec.LastRun = lastRun[rec.ID]
		out[i] = models.Restore(rec)
	}
	return out, nil
}

func listWhere(f ListFilter) (string, pgx.NamedArgs) {
	where := []string{`a."projectId" = @projectId`}
	args := pgx.NamedArgs{"projectId": f.ProjectID}
	if f.Search != nil && *f.Search != "" {
		where = append(where, `a.name ILIKE @search`)
		args["search"] = "%" + EscapeLike(*f.Search) + "%"
	}
	if f.EventType != nil {
		where = append(where, `a."eventType" = @eventType`)
		args["eventType"] = string(*f.EventType)
	}
	if f.Enabled != nil {
		where = append(where, `a.enabled = @enabled`)
		args["enabled"] = *f.Enabled
	}
	if f.ApplicationID != nil {
		where = append(where, `a."applicationId" = @applicationId`)
		args["applicationId"] = *f.ApplicationID
	}
	return strings.Join(where, " AND "), args
}

func (s *postgres) List(ctx context.Context, f ListFilter) ([]*models.Alert, int, error) {
	q := s.conn.Reader(pgtx.Replica)
	where, args := listWhere(f)
	var total int
	if err := q.QueryRow(ctx, `SELECT count(*) FROM pki_alerts_v2 a WHERE `+where, args).Scan(&total); err != nil {
		return nil, 0, dbErr("List", err)
	}
	page := ` ORDER BY a."createdAt" DESC`
	if f.Limit > 0 {
		page += ` LIMIT @limit`
		args["limit"] = f.Limit
	}
	if f.Offset > 0 {
		page += ` OFFSET @offset`
		args["offset"] = f.Offset
	}
	rows, err := q.Query(ctx, `SELECT `+alertColumns+` FROM pki_alerts_v2 a WHERE `+where+page, args)
	if err != nil {
		return nil, 0, dbErr("List", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[alertRow])
	if err != nil {
		return nil, 0, dbErr("List", err)
	}
	recs := make([]models.Record, len(found))
	for i, r := range found {
		if recs[i], err = r.record(); err != nil {
			return nil, 0, dbErr("List", err)
		}
	}
	alerts, err := s.attach(ctx, recs)
	if err != nil {
		return nil, 0, err
	}
	return alerts, total, nil
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM pki_alerts_v2 WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("Delete", err)
	}
	return nil
}

// EscapeLike escapes the LIKE wildcards of s so it matches literally.
func EscapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\\\`, `%`, `\%`, `_`, `\_`, `'`, `''`).Replace(s)
}

var errUnsafeLike = errors.New("invalid characters in input. Only alphanumeric characters, spaces, hyphens, underscores, dots, @ and * are allowed")

func likeArg(v string) (string, error) {
	if !models.LikeSafe(v) {
		return "", errUnsafeLike
	}
	return EscapeLike(v), nil
}

type sqlWhere struct {
	clauses []string
	args    pgx.NamedArgs
}

func (w *sqlWhere) arg(v any) string {
	name := fmt.Sprintf("p%d", len(w.args))
	w.args[name] = v
	return "@" + name
}

func (w *sqlWhere) add(clause string) { w.clauses = append(w.clauses, clause) }

func (w *sqlWhere) sql() string { return strings.Join(w.clauses, " AND ") }

// textFilter applies a profile_name or common_name rule to column, as the TS filter utils do.
func (w *sqlWhere) textFilter(column string, rule models.FilterRule) error {
	v := rule.Value
	switch rule.Operator {
	case models.OpEquals:
		w.add(column + " = " + w.arg(firstString(v)))
	case models.OpMatches:
		if v.IsList() {
			w.add(column + " = ANY(" + w.arg(v.List) + ")")
			return nil
		}
		p, err := likeArg(firstString(v))
		if err != nil {
			return err
		}
		w.add(column + " ILIKE " + w.arg("%"+p+"%"))
	case models.OpContains:
		var ors []string
		for _, s := range v.Strings() {
			p, err := likeArg(s)
			if err != nil {
				return err
			}
			ors = append(ors, column+" ILIKE "+w.arg("%"+p+"%"))
		}
		if len(ors) > 0 {
			w.add("(" + strings.Join(ors, " OR ") + ")")
		}
	case models.OpStartsWith:
		p, err := likeArg(firstString(v))
		if err != nil {
			return err
		}
		w.add(column + " ILIKE " + w.arg(p+"%"))
	case models.OpEndsWith:
		p, err := likeArg(firstString(v))
		if err != nil {
			return err
		}
		w.add(column + " ILIKE " + w.arg("%"+p))
	}
	return nil
}

// sanFilter matches against the serialized altNames column.
func (w *sqlWhere) sanFilter(rule models.FilterRule) {
	v := rule.Value
	switch rule.Operator {
	case models.OpEquals:
		w.add(`certificates."altNames" @> ` + w.arg(`["`+firstString(v)+`"]`) + `::jsonb`)
	case models.OpMatches, models.OpContains:
		var ors []string
		for _, s := range v.Strings() {
			ors = append(ors, `certificates."altNames"::text ILIKE `+w.arg(`%"`+s+`"%`))
		}
		if len(ors) > 0 {
			w.add("(" + strings.Join(ors, " OR ") + ")")
		}
	case models.OpStartsWith:
		w.add(`certificates."altNames"::text ILIKE ` + w.arg(`%"`+firstString(v)+`%`))
	case models.OpEndsWith:
		w.add(`certificates."altNames"::text ILIKE ` + w.arg(`%`+firstString(v)+`"%`))
	}
}

func firstString(v models.FilterValue) string {
	if v.Str != nil {
		return *v.Str
	}
	if len(v.List) > 0 {
		return v.List[0]
	}
	return ""
}

func certificateWhere(q models.MatchQuery) (*sqlWhere, error) {
	w := &sqlWhere{args: pgx.NamedArgs{}}
	w.add(`certificates."projectId" = ` + w.arg(q.ProjectID))
	for _, rule := range q.Filters {
		switch rule.Field {
		case models.FieldProfileName:
			if err := w.textFilter("profile.slug", rule); err != nil {
				return nil, err
			}
		case models.FieldCommonName:
			if err := w.textFilter(`certificates."commonName"`, rule); err != nil {
				return nil, err
			}
		case models.FieldSAN:
			w.sanFilter(rule)
		case models.FieldIncludeCAs:
		}
	}
	if q.ApplicationID != nil {
		w.add(`certificates."applicationId" = ` + w.arg(*q.ApplicationID))
	}
	if q.Interval != nil || q.LiveOnly {
		w.add(`certificates."notAfter" > NOW()`)
		w.add(`certificates.status <> 'revoked'`)
	}
	if q.Interval != nil {
		w.add(`certificates."notAfter" <= NOW() + ` + w.arg(*q.Interval) + `::interval`)
	}
	w.add(`certificates."renewedByCertificateId" IS NULL`)
	w.add(`certificates."deletedAt" IS NULL`)
	if q.ExcludeAlertedBy != nil {
		w.add(`NOT EXISTS (SELECT 1 FROM pki_alert_history h
			JOIN pki_alert_history_certificate hc ON h.id = hc."alertHistoryId"
			WHERE h."alertId" = ` + w.arg(*q.ExcludeAlertedBy) + ` AND hc."certificateId" = certificates.id)`)
	}
	return w, nil
}

func caWhere(q models.MatchQuery) (*sqlWhere, error) {
	w := &sqlWhere{args: pgx.NamedArgs{}}
	w.add(`ca."projectId" = ` + w.arg(q.ProjectID))
	w.add(`ica."caId" IS NOT NULL`)
	for _, rule := range q.Filters {
		if rule.Field == models.FieldCommonName {
			if err := w.textFilter(`ica."commonName"`, rule); err != nil {
				return nil, err
			}
		}
	}
	if q.Interval != nil {
		w.add(`ica."notAfter" > NOW()`)
		w.add(`ica."notAfter" <= NOW() + ` + w.arg(*q.Interval) + `::interval`)
	}
	return w, nil
}

type certRow struct {
	ID              uuid.UUID  `db:"id"`
	SerialNumber    string     `db:"serialNumber"`
	CommonName      string     `db:"commonName"`
	NotBefore       time.Time  `db:"notBefore"`
	NotAfter        time.Time  `db:"notAfter"`
	Status          string     `db:"status"`
	ProfileID       *uuid.UUID `db:"profileId"`
	PkiSubscriberID *uuid.UUID `db:"pkiSubscriberId"`
	ProfileName     *string    `db:"profileName"`
}

type caRow struct {
	ID           uuid.UUID `db:"id"`
	SerialNumber string    `db:"serialNumber"`
	CommonName   string    `db:"commonName"`
	NotBefore    time.Time `db:"notBefore"`
	NotAfter     time.Time `db:"notAfter"`
}

const certFrom = ` FROM certificates LEFT JOIN pki_certificate_profiles profile ON certificates."profileId" = profile.id`
const caFrom = ` FROM certificate_authorities ca JOIN internal_certificate_authorities ica ON ca.id = ica."caId"`

func (s *postgres) MatchCertificates(ctx context.Context, q models.MatchQuery) ([]models.MatchedCertificate, int, error) {
	db := s.conn.Reader(pgtx.Replica)
	limit := q.Limit
	if limit <= 0 {
		limit = 10
	}
	offset := q.Offset

	var caTotal int
	var cas *sqlWhere
	if q.IncludesCAs() {
		var err error
		if cas, err = caWhere(q); err != nil {
			return nil, 0, dbErr("MatchCertificates", err)
		}
		if err := db.QueryRow(ctx, `SELECT count(*)`+caFrom+` WHERE `+cas.sql(), cas.args).Scan(&caTotal); err != nil {
			return nil, 0, dbErr("MatchCertificates", err)
		}
	}
	certs, err := certificateWhere(q)
	if err != nil {
		return nil, 0, dbErr("MatchCertificates", err)
	}
	var certTotal int
	if err := db.QueryRow(ctx, `SELECT count(*)`+certFrom+` WHERE `+certs.sql(), certs.args).Scan(&certTotal); err != nil {
		return nil, 0, dbErr("MatchCertificates", err)
	}

	var out []models.MatchedCertificate
	fetchCerts := func(n, skip int) error {
		args := pgx.NamedArgs{"limit": n, "offset": skip}
		for k, v := range certs.args {
			args[k] = v
		}
		rows, err := db.Query(ctx, `SELECT certificates.id, certificates."serialNumber", certificates."commonName",
			certificates."notBefore", certificates."notAfter", certificates.status, certificates."profileId",
			certificates."pkiSubscriberId", profile.slug AS "profileName"`+certFrom+` WHERE `+certs.sql()+
			` ORDER BY certificates."notAfter" ASC LIMIT @limit OFFSET @offset`, args)
		if err != nil {
			return err
		}
		found, err := pgx.CollectRows(rows, pgx.RowToStructByName[certRow])
		if err != nil {
			return err
		}
		for _, c := range found {
			origin := models.OriginUnknown
			if c.ProfileID != nil {
				origin = models.OriginProfile
			} else if c.PkiSubscriberID != nil {
				origin = models.OriginImport
			}
			profileName := c.ProfileName
			if profileName != nil && *profileName == "" {
				profileName = nil
			}
			// altNames is a text column, so the TS DAL never sees an array and always reports no SANs.
			out = append(out, models.MatchedCertificate{
				ID: c.ID, SerialNumber: c.SerialNumber, CommonName: c.CommonName, SAN: []string{},
				ProfileName: profileName, EnrollmentType: origin, NotBefore: c.NotBefore, NotAfter: c.NotAfter, Status: c.Status,
			})
		}
		return nil
	}

	if offset < caTotal {
		caLimit := min(limit, caTotal-offset)
		args := pgx.NamedArgs{"limit": caLimit, "offset": offset}
		for k, v := range cas.args {
			args[k] = v
		}
		rows, err := db.Query(ctx, `SELECT ca.id, ica."serialNumber", ica."commonName", ica."notBefore", ica."notAfter"`+
			caFrom+` WHERE `+cas.sql()+` ORDER BY ica."notAfter" ASC LIMIT @limit OFFSET @offset`, args)
		if err != nil {
			return nil, 0, dbErr("MatchCertificates", err)
		}
		found, err := pgx.CollectRows(rows, pgx.RowToStructByName[caRow])
		if err != nil {
			return nil, 0, dbErr("MatchCertificates", err)
		}
		for _, c := range found {
			out = append(out, models.MatchedCertificate{
				ID: c.ID, SerialNumber: c.SerialNumber, CommonName: c.CommonName, SAN: []string{},
				EnrollmentType: models.OriginCA, NotBefore: c.NotBefore, NotAfter: c.NotAfter, Status: "active",
			})
		}
		if rest := limit - caLimit; rest > 0 && certTotal > 0 {
			if err := fetchCerts(rest, 0); err != nil {
				return nil, 0, dbErr("MatchCertificates", err)
			}
		}
	} else if err := fetchCerts(limit, offset-caTotal); err != nil {
		return nil, 0, dbErr("MatchCertificates", err)
	}
	if out == nil {
		out = []models.MatchedCertificate{}
	}
	return out, caTotal + certTotal, nil
}
