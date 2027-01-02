package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlog/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	exportCountHeader     = "X-Audit-Log-Export-Count"
	exportTruncatedHeader = "X-Audit-Log-Export-Truncated"

	secretNameMaxLength   = 500
	logUnsafeTextMessage  = "Value cannot contain control, escape, bidirectional or zero-width characters"
	unsafeMetadataKeyText = "Event metadata keys may only contain letters, numbers, and underscores"
)

var safeMetadataKey = regexp.MustCompile(`^[a-zA-Z0-9_]+$`)

// exportFormat writes the logs of an export as one file.
type exportFormat struct {
	name        string
	contentType string
	header      string
	row         func(item *logItem, index int) (string, error)
	footer      func(count int) string
}

var exportFormats = map[string]*exportFormat{
	"json": {
		name: "json", contentType: "application/json; charset=utf-8", header: "[",
		row: func(item *logItem, index int) (string, error) {
			encoded, err := marshalLikeJS(item)
			if err != nil {
				return "", err
			}
			if index == 0 {
				return "\n" + encoded, nil
			}
			return ",\n" + encoded, nil
		},
		footer: func(count int) string {
			if count > 0 {
				return "\n]\n"
			}
			return "]\n"
		},
	},
	"csv": {
		name: "csv", contentType: "text/csv; charset=utf-8",
		header: "id,createdAt,orgId,projectId,projectName,eventType,eventClass,actorType,actorId,actorName,ipAddress,userAgentType,userAgent,eventMetadata,actorMetadata\n",
		row: func(item *logItem, _ int) (string, error) {
			row, err := csvRow(item)
			return row + "\n", err
		},
		footer: func(int) string { return "" },
	},
}

// marshalLikeJS encodes as JSON.stringify does: no HTML escaping and no trailing newline.
func marshalLikeJS(value any) (string, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(value); err != nil {
		return "", err
	}
	return strings.TrimSuffix(buf.String(), "\n"), nil
}

// A spreadsheet runs a cell starting with one of these as a formula, so the cell gets a leading quote.
const csvFormulaPrefixes = "=+-@\t\r\n\uFF1D\uFF0B\uFF0D\uFF20"

func escapeCSVCell(text string) string {
	if text == "" {
		return ""
	}
	if first, _ := utf8.DecodeRuneInString(text); strings.ContainsRune(csvFormulaPrefixes, first) {
		text = "'" + text
	}
	if strings.ContainsAny(text, "\",\r\n") {
		return `"` + strings.ReplaceAll(text, `"`, `""`) + `"`
	}
	return text
}

func actorIDOf(actor *logActor) string {
	key := models.ActorMetadataIDKey(actor.Type)
	if key == "" {
		return ""
	}
	id, _ := actor.Metadata[key].(string) //nolint:errcheck // a missing or non-string id is no id
	return id
}

func actorNameOf(actor *logActor) string {
	for _, key := range []string{"email", "name", "username"} {
		if name, ok := actor.Metadata[key].(string); ok && name != "" {
			return name
		}
	}
	return actorIDOf(actor)
}

func csvRow(item *logItem) (string, error) {
	eventMetadata, err := marshalLikeJS(item.Event.Metadata)
	if err != nil {
		return "", err
	}
	actorMetadata, err := marshalLikeJS(item.Actor.Metadata)
	if err != nil {
		return "", err
	}
	optional := func(value *string) string {
		if value == nil {
			return ""
		}
		return *value
	}
	cells := []string{
		item.ID, time.Time(item.CreatedAt).UTC().Format("2006-01-02T15:04:05.000Z"), optional(item.OrgID), optional(item.ProjectID),
		optional(item.ProjectName), item.Event.Type, string(item.Event.Class), item.Actor.Type, actorIDOf(&item.Actor),
		actorNameOf(&item.Actor), optional(item.IPAddress), optional(item.UserAgentType), optional(item.UserAgent),
		eventMetadata, actorMetadata,
	}
	for i, cell := range cells {
		cells[i] = escapeCSVCell(cell)
	}
	return strings.Join(cells, ","), nil
}

func toLogItem(log *models.Log) logItem {
	return logItem{
		logRow: toLogRow(log),
		Event:  logEvent{Type: log.EventType, Class: auditlog.ClassOf(auditlog.EventType(log.EventType)), Metadata: log.EventMetadata},
		Actor:  logActor{Type: log.Actor, Metadata: log.ActorMetadata},
	}
}

// containsLogUnsafeCharacters matches what the audit sink strips from single-line free text.
func containsLogUnsafeCharacters(value string) bool {
	if !utf8.ValidString(value) {
		return true
	}
	for _, r := range value {
		switch {
		case r <= 0x1f, r >= 0x7f && r <= 0x9f, r == 0x2028, r == 0x2029, r >= 0xE0000 && r <= 0xE007F:
			return true
		case unicode.Is(unicode.Cf, r) && r != 0x200C && r != 0x200D:
			return true
		}
	}
	return false
}

type exportReq struct {
	ProjectID     string `query:"projectId" doc:"Optionally export only the logs of this project."`
	Environment   string `query:"environment" doc:"The environment to filter logs by."`
	ActorType     string `query:"actorType" doc:"The actor type to filter the audit logs by."`
	SecretPath    string `query:"secretPath" doc:"The path to filter logs by."`
	SecretKey     string `query:"secretKey" doc:"The key of the secret to filter logs by."`
	EventType     string `query:"eventType" doc:"The type of the event to export, as a comma-separated list."`
	EventClass    string `query:"eventClass" doc:"The event classes to filter by, as a comma-separated list."`
	UserAgentType string `query:"userAgentType" doc:"Choose which consuming application to export audit logs for."`
	EventMetadata string `query:"eventMetadata" doc:"Filter by event metadata key-value pairs. Formatted as key1=value1,key2=value2."`
	StartDate     string `query:"startDate" doc:"The date to start the export from."`
	EndDate       string `query:"endDate" doc:"The date to end the export at."`
	Actor         string `query:"actor" doc:"The actor to filter the audit logs by."`
	Certificate   string `query:"certificate" doc:"A certificate's id, serial number, thumbprint or common name."`
	Format        string `query:"format" default:"json" enum:"json,csv" doc:"The file format of the export."`
}

// validateExport applies the rules the export adds to the shared filters: every value is copied
// into the export's own audit log, so free text must be safe to log.
func validateExport(_ context.Context, req *exportReq) error {
	if _, ok := exportFormats[req.Format]; !ok {
		return errutil.Invalid("Invalid enum value. Expected 'json' | 'csv', received '"+req.Format+"'", "format")
	}
	req.ProjectID, req.Environment, req.Actor = strings.TrimSpace(req.ProjectID), strings.TrimSpace(req.Environment), strings.TrimSpace(req.Actor)
	tooLong := func(limit int) string { return fmt.Sprintf("String must contain at most %d character(s)", limit) }
	for _, check := range []struct {
		field, value string
		limit        int
	}{
		{"projectId", req.ProjectID, 36}, {"environment", req.Environment, 255}, {"secretPath", req.SecretPath, 5200},
		{"actor", req.Actor, 255}, {"eventMetadata", req.EventMetadata, 2048},
	} {
		if utf8.RuneCountInString(check.value) > check.limit {
			return errutil.Invalid(tooLong(check.limit), check.field)
		}
	}
	if utf8.RuneCountInString(req.SecretKey) > secretNameMaxLength {
		return errutil.Invalid(fmt.Sprintf("Secret key must be %d or fewer characters", secretNameMaxLength), "secretKey")
	}
	for field, value := range map[string]string{
		"environment": req.Environment, "secretPath": req.SecretPath, "secretKey": req.SecretKey, "actor": req.Actor,
		"certificate": req.Certificate, "eventMetadata": req.EventMetadata,
	} {
		if containsLogUnsafeCharacters(value) {
			return errutil.Invalid(logUnsafeTextMessage, field)
		}
	}
	if req.ProjectID == "" {
		for _, check := range []struct{ field, value string }{
			{"environment", req.Environment}, {"secretPath", req.SecretPath}, {"secretKey", req.SecretKey},
		} {
			if check.value != "" {
				return errutil.Invalid("projectId is required when filtering by "+check.field, check.field)
			}
		}
	}
	for key := range parseEventMetadata(req.EventMetadata) {
		if !safeMetadataKey.MatchString(key) {
			return errutil.Invalid(unsafeMetadataKeyText, "eventMetadata")
		}
	}
	return nil
}

// exportFile is a finished export waiting to be sent. It is written in full first, so a failed
// read is an error response and never half a file.
type exportFile struct {
	format    *exportFormat
	path      string
	filename  string
	result    *service.ExportResult
	afterSend func(completed bool)
}

func (f *exportFile) Respond(w http.ResponseWriter, r *http.Request) error {
	defer os.Remove(f.path) //nolint:errcheck // a leftover temp file is the OS's to clean
	file, err := os.Open(f.path)
	if err != nil {
		return errutil.InternalServer("Failed to export audit logs").WithErrf("open export file: %w", err)
	}
	defer file.Close() //nolint:errcheck // read-only

	h := w.Header()
	h.Set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate")
	h.Set("Pragma", "no-cache")
	h.Set("Expires", "0")
	h.Set("Surrogate-Control", "no-store")
	h.Set("Content-Type", f.format.contentType)
	h.Set("Content-Disposition", `attachment; filename="`+f.filename+`"`)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set(exportCountHeader, fmt.Sprint(f.result.Count))
	h.Set(exportTruncatedHeader, fmt.Sprint(f.result.Truncated))
	h.Set("Access-Control-Expose-Headers", "Content-Disposition, "+exportCountHeader+", "+exportTruncatedHeader)
	w.WriteHeader(http.StatusOK)
	_, copyErr := io.Copy(w, file)
	// Recorded once the file is sent or the download stops, so `completed` says whether the caller got all of it.
	f.afterSend(copyErr == nil && r.Context().Err() == nil)
	return nil
}

// clientGone answers an export whose caller hung up: nothing is written and nothing is recorded.
type clientGone struct{}

func (clientGone) Respond(http.ResponseWriter, *http.Request) error { return nil }

type exportRes struct{ route.Responder }

func (r *exportRes) Respond(w http.ResponseWriter, req *http.Request) error {
	return r.Responder.Respond(w, req)
}

func optionalString(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

// exportAuditFilters are the filters an export was asked for, for its own audit log. Empty values
// are left out; the project and dates are recorded on the log itself.
func exportAuditFilters(req *exportReq, in *service.ReadInput) *auditlog.ExportAuditLogsEventMetadataFilters {
	filters := &auditlog.ExportAuditLogsEventMetadataFilters{
		ActorType: optionalString(req.ActorType), ActorID: optionalString(req.Actor), UserAgentType: optionalString(req.UserAgentType),
		Environment: optionalString(req.Environment), SecretPath: optionalString(in.Secret.SecretPath),
		SecretKey: optionalString(req.SecretKey), Certificate: optionalString(in.Certificate),
	}
	if req.EventType != "" {
		filters.EventType = uniqueList(req.EventType)
	}
	if req.EventClass != "" {
		filters.EventClass = uniqueList(req.EventClass)
	}
	if metadata := parseEventMetadata(req.EventMetadata); len(metadata) > 0 {
		filters.EventMetadata = metadata
	}
	if encoded, err := json.Marshal(filters); err != nil || string(encoded) == "{}" {
		return nil
	}
	return filters
}

func (h *Handler) export(ctx context.Context, req *exportReq) (*exportRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	in, err := h.readInput(&filterQuery{
		ProjectID: req.ProjectID, Environment: req.Environment, ActorType: req.ActorType, SecretPath: req.SecretPath,
		SecretKey: req.SecretKey, EventType: req.EventType, EventClass: req.EventClass, UserAgentType: req.UserAgentType,
		EventMetadata: req.EventMetadata, StartDate: req.StartDate, EndDate: req.EndDate, Actor: req.Actor,
		Certificate: req.Certificate,
	})
	if err != nil {
		return nil, err
	}
	format := exportFormats[req.Format]

	file, err := os.CreateTemp("", "audit-log-export-*."+format.name)
	if err != nil {
		return nil, errutil.InternalServer("Failed to export audit logs").WithErrf("create export file: %w", err)
	}
	discard := func() {
		file.Close()           //nolint:errcheck,gosec // the file is being thrown away
		os.Remove(file.Name()) //nolint:errcheck,gosec // a leftover temp file is the OS's to clean
	}
	if _, err := file.WriteString(format.header); err != nil {
		discard()
		return nil, errutil.InternalServer("Failed to export audit logs").WithErrf("write export header: %w", err)
	}
	written := 0
	result, err := h.query.Export(ctx, actor, in, func(logs []*models.Log) error {
		var chunk strings.Builder
		for _, log := range logs {
			item := toLogItem(log)
			row, err := format.row(&item, written)
			if err != nil {
				return errutil.InternalServer("Failed to export audit logs").WithErrf("encode export row: %w", err)
			}
			chunk.WriteString(row)
			written++
		}
		if _, err := file.WriteString(chunk.String()); err != nil {
			return errutil.InternalServer("Failed to export audit logs").WithErrf("write export rows: %w", err)
		}
		return nil
	})
	if err == nil {
		_, err = file.WriteString(format.footer(written))
	}
	if err == nil {
		err = file.Close()
	}
	if err != nil {
		discard()
		if ctx.Err() != nil {
			return &exportRes{clientGone{}}, nil //nolint:nilerr // the client left; there is nobody to send an error to
		}
		var expected *errutil.Error
		if errors.As(err, &expected) {
			return nil, err
		}
		return nil, errutil.InternalServer("Failed to export audit logs").WithErrf("finish export file: %w", err)
	}

	startDate, endDate := req.StartDate, req.EndDate
	if startDate == "" {
		startDate = in.StartDate.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	if endDate == "" {
		endDate = in.EndDate.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	// The request's context ends with the response, and the log is recorded after the file is sent.
	recordCtx := context.WithoutCancel(ctx)
	return &exportRes{&exportFile{
		format: format, path: file.Name(), result: result,
		filename: "audit-logs-" + h.now().UTC().Format("2006-01-02") + "." + format.name,
		afterSend: func(completed bool) {
			h.recorder.Record(recordCtx, actor, &auditlog.RecordInput{
				ProjectID: req.ProjectID,
				Event: auditlog.Event{Type: auditlog.EventTypeExportAuditLogs, Metadata: auditlog.ExportAuditLogsEventMetadata{
					Format: format.name, ExportedCount: result.Count, Truncated: result.Truncated, Completed: completed,
					StartDate: startDate, EndDate: endDate, Filters: exportAuditFilters(req, in),
				}},
			})
		},
	}}, nil
}

type storageStatusRes struct {
	ClickHouseConfigured       bool  `json:"clickHouseConfigured"`
	AuditLogGenerationDisabled bool  `json:"auditLogGenerationDisabled"`
	AuditLogStorageDisabled    bool  `json:"auditLogStorageDisabled"`
	AuditLogRowCount           int64 `json:"auditLogRowCount"`
}

func (h *Handler) storageStatus(ctx context.Context, _ *route.Empty) (*storageStatusRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	status, err := h.storage.PostgresStatus(ctx, actor)
	if err != nil {
		return nil, err
	}
	return &storageStatusRes{
		ClickHouseConfigured: status.ClickHouseConfigured, AuditLogGenerationDisabled: status.GenerationDisabled,
		AuditLogStorageDisabled: status.StorageDisabled, AuditLogRowCount: status.RowCount,
	}, nil
}
