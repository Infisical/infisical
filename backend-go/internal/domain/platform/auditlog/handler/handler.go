// Package handler exposes stored audit logs over HTTP.
// Spec: backend/src/domains/platform/audit-log-storage/ee/router/{org-audit-log-router,deprecated-project-audit-log-router}.ts.
package handler

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/auditlog/models"
	"github.com/infisical/api/internal/domain/platform/auditlog/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// The rate-limit buckets of rateLimiter.ts that only these routes use.
const (
	auditLogCountLimit  route.RateLimit = "auditLogCount"
	auditLogExportLimit route.RateLimit = "auditLogExport"
	aiPromptLimit       route.RateLimit = "aiPrompt"
)

// Recorder writes the audit log of reading audit logs.
type Recorder interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

type Handler struct {
	query    *service.Query
	storage  *service.Storage
	recorder Recorder
	now      func() time.Time
}

func New(query *service.Query, storage *service.Storage, recorder Recorder) *Handler {
	return &Handler{query: query, storage: storage, recorder: recorder, now: time.Now}
}

// jsonTime encodes like a JavaScript Date: UTC with milliseconds.
type jsonTime time.Time

func (t jsonTime) MarshalJSON() ([]byte, error) {
	return []byte(time.Time(t).UTC().Format(`"2006-01-02T15:04:05.000Z"`)), nil
}

type (
	logEvent struct {
		Type     string              `json:"type"`
		Class    auditlog.EventClass `json:"class"`
		Metadata map[string]any      `json:"metadata"`
	}
	// The deprecated project route predates event classes.
	classlessEvent struct {
		Type     string         `json:"type"`
		Metadata map[string]any `json:"metadata"`
	}
	logActor struct {
		Type     string         `json:"type"`
		Metadata map[string]any `json:"metadata"`
	}
	// logRow is AuditLogsSchema without the event and actor columns.
	logRow struct {
		ID            string    `json:"id"`
		IPAddress     *string   `json:"ipAddress"`
		UserAgent     *string   `json:"userAgent"`
		UserAgentType *string   `json:"userAgentType"`
		ExpiresAt     *jsonTime `json:"expiresAt"`
		CreatedAt     jsonTime  `json:"createdAt"`
		UpdatedAt     jsonTime  `json:"updatedAt"`
		OrgID         *string   `json:"orgId"`
		ProjectID     *string   `json:"projectId"`
		ProjectName   *string   `json:"projectName"`
	}
	logItem struct {
		logRow
		Event logEvent `json:"event"`
		Actor logActor `json:"actor"`
	}
	classlessLogItem struct {
		logRow
		Event classlessEvent `json:"event"`
		Actor logActor       `json:"actor"`
	}
)

func nullable(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func toLogRow(log *models.Log) logRow {
	row := logRow{
		ID: log.ID, IPAddress: nullable(log.IPAddress), UserAgent: nullable(log.UserAgent),
		UserAgentType: nullable(log.UserAgentType), OrgID: nullable(log.OrgID), ProjectID: nullable(log.ProjectID),
		ProjectName: nullable(log.ProjectName),
		// The list reports createdAt as updatedAt: a log never changes.
		CreatedAt: jsonTime(log.CreatedAt), UpdatedAt: jsonTime(log.CreatedAt),
	}
	if !log.ExpiresAt.IsZero() {
		expiresAt := jsonTime(log.ExpiresAt)
		row.ExpiresAt = &expiresAt
	}
	return row
}

// filterQuery is the query string every read shares (auditLogFilterFields).
type filterQuery struct {
	ProjectID     string
	Environment   string
	ActorType     string
	SecretPath    string
	SecretKey     string
	EventType     string
	EventClass    string
	UserAgentType string
	EventMetadata string
	StartDate     string
	EndDate       string
	Actor         string
	Certificate   string
}

var actorTypes = []string{
	"platform", "acmeProfile", "acmeAccount", "estAccount", "scepAccount", "microsoftAutoenrollmentAccount", "user",
	"service", "identity", "scimClient", "kmipClient", "unknownUser", "gateway", "relay", "kmipServer", "agentVaultProxy",
}

var userAgentTypes = []string{"web", "cli", "k8-operator", "terraform", "other", "InfisicalPythonSDK", "InfisicalNodeSDK", "remote-mcp", "slack"}

// uniqueList splits a comma list and drops repeats, keeping the first of each.
func uniqueList(value string) []string {
	var items []string
	for item := range strings.SplitSeq(value, ",") {
		if !slices.Contains(items, item) {
			items = append(items, item)
		}
	}
	return items
}

// parseEventMetadata reads "key=value,key=value"; pairs without a key or a value are ignored.
func parseEventMetadata(value string) map[string]string {
	if value == "" {
		return nil
	}
	metadata := map[string]string{}
	for pair := range strings.SplitSeq(value, ",") {
		if key, val, found := strings.Cut(pair, "="); found && key != "" && val != "" {
			metadata[key] = val
		}
	}
	return metadata
}

func parseDate(value, field string) (time.Time, error) {
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil || !strings.HasSuffix(value, "Z") {
		return time.Time{}, errutil.Invalid("Invalid datetime", field)
	}
	return parsed, nil
}

// readInput validates the shared filters. A read without dates covers today, from midnight UTC until now.
func (h *Handler) readInput(q *filterQuery) (*service.ReadInput, error) {
	in := &service.ReadInput{Certificate: strings.TrimSpace(q.Certificate)}
	in.ProjectID, in.UserAgentType, in.ActorType, in.ActorID = q.ProjectID, q.UserAgentType, q.ActorType, q.Actor
	in.Secret = models.SecretFilter{Environment: q.Environment, SecretKey: q.SecretKey, SecretPath: q.SecretPath}
	if len(q.SecretPath) > 1 {
		in.Secret.SecretPath = strings.TrimSuffix(q.SecretPath, "/")
	}
	in.EventMetadata = parseEventMetadata(q.EventMetadata)

	if q.ActorType != "" && !slices.Contains(actorTypes, q.ActorType) {
		return nil, errutil.Invalid("Invalid actor type", "actorType")
	}
	if q.UserAgentType != "" && !slices.Contains(userAgentTypes, q.UserAgentType) {
		return nil, errutil.Invalid("Invalid user agent type", "userAgentType")
	}
	if q.EventType != "" {
		for _, name := range uniqueList(q.EventType) {
			if !auditlog.EventType(name).IsKnown() {
				return nil, errutil.Invalid("Invalid event type", "eventType")
			}
			in.EventTypes = append(in.EventTypes, auditlog.EventType(name))
		}
	}
	if q.EventClass != "" {
		for _, name := range uniqueList(q.EventClass) {
			if !auditlog.EventClass(name).IsKnown() {
				return nil, errutil.Invalid("Invalid event class", "eventClass")
			}
			in.EventClasses = append(in.EventClasses, auditlog.EventClass(name))
		}
	}
	if q.Certificate != "" {
		if in.Certificate == "" || len(in.Certificate) > 255 {
			return nil, errutil.Invalid("Certificate filter must be between 1 and 255 characters", "certificate")
		}
		if strings.ContainsFunc(in.Certificate, func(r rune) bool { return r < 0x20 || r == 0x7f }) {
			return nil, errutil.Invalid("Certificate filter can't contain control characters", "certificate")
		}
	}

	now := h.now().UTC()
	in.StartDate = time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	in.EndDate = now
	var err error
	if q.StartDate != "" {
		if in.StartDate, err = parseDate(q.StartDate, "startDate"); err != nil {
			return nil, err
		}
	}
	if q.EndDate != "" {
		if in.EndDate, err = parseDate(q.EndDate, "endDate"); err != nil {
			return nil, err
		}
	}
	if q.StartDate != "" && q.EndDate != "" {
		if in.EndDate.Before(in.StartDate) {
			return nil, errutil.Invalid("End date cannot be before start date", "endDate")
		}
		if in.EndDate.Sub(in.StartDate) > models.MaxRangeDays*24*time.Hour {
			return nil, errutil.Invalid("Dates must be within 3 months", "endDate")
		}
	}
	return in, nil
}

type (
	listReq struct {
		ProjectID     string `query:"projectId" doc:"Optionally filter logs by project ID."`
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
		Offset        int    `query:"offset" default:"0" doc:"The offset to start from."`
		Limit         int    `query:"limit" default:"20" validate:"max=1000" doc:"The number of audit logs to return."`
	}
	listRes struct {
		AuditLogs []logItem `json:"auditLogs"`
	}

	countReq struct {
		ProjectID     string `query:"projectId"`
		Environment   string `query:"environment"`
		ActorType     string `query:"actorType"`
		SecretPath    string `query:"secretPath"`
		SecretKey     string `query:"secretKey"`
		EventType     string `query:"eventType"`
		EventClass    string `query:"eventClass"`
		UserAgentType string `query:"userAgentType"`
		EventMetadata string `query:"eventMetadata"`
		StartDate     string `query:"startDate"`
		EndDate       string `query:"endDate"`
		Actor         string `query:"actor"`
		Certificate   string `query:"certificate"`
	}
	countRes struct {
		Count     int  `json:"count" doc:"The number of matching audit logs, up to the cap."`
		Truncated bool `json:"truncated" doc:"Whether more logs matched than the cap."`
	}

	projectListReq struct {
		WorkspaceID   string `path:"workspaceId" doc:"Optionally filter logs by project ID."`
		EventType     string `query:"eventType"`
		UserAgentType string `query:"userAgentType"`
		StartDate     string `query:"startDate"`
		EndDate       string `query:"endDate"`
		Offset        int    `query:"offset" default:"0"`
		Limit         int    `query:"limit" default:"20" validate:"max=1000"`
		Actor         string `query:"actor"`
		ActorType     string `query:"actorType"`
	}
	projectListRes struct {
		AuditLogs []classlessLogItem `json:"auditLogs"`
	}
)

func notImplemented(what string) error {
	return errutil.InternalServer("%s is not implemented in the Go backend yet", what).WithStatus(http.StatusNotImplemented).WithName("NotImplemented")
}

var readAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

// RegisterOrganization registers the routes; prefix is /api/v1/organization. The paths are registered whole rather than
// under a sub-router because other capabilities mount routes under the same prefix.
func (h *Handler) RegisterOrganization(r *route.Router, prefix string) {
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: prefix + "/audit-logs", OperationID: "listOrganizationAuditLogs",
		Description: "Get all audit logs for an organization", Tags: []string{"Audit Logs"},
		RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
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
			logs, err := h.query.List(ctx, actor, in, models.Page{Limit: req.Limit, Offset: req.Offset})
			if err != nil {
				return nil, err
			}
			if req.Offset == 0 {
				h.recorder.Record(ctx, actor, &auditlog.RecordInput{
					ProjectID: req.ProjectID,
					Event:     auditlog.Event{Type: auditlog.EventTypeViewAuditLogs, Metadata: struct{}{}},
				})
			}
			res := &listRes{AuditLogs: make([]logItem, len(logs))}
			for i, log := range logs {
				res.AuditLogs[i] = logItem{
					logRow: toLogRow(log),
					Event:  logEvent{Type: log.EventType, Class: auditlog.ClassOf(auditlog.EventType(log.EventType)), Metadata: log.EventMetadata},
					Actor:  logActor{Type: log.Actor, Metadata: log.ActorMetadata},
				}
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[countReq, countRes]{
		Method: http.MethodGet, Path: prefix + "/audit-logs/count", OperationID: "countOrganizationAuditLogs",
		Description: "Count audit logs for an organization that match the same filters as the export. The count stops at 10,000.",
		Tags:        []string{"Audit Logs"}, RateLimit: auditLogCountLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *countReq) (*countRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in, err := h.readInput((*filterQuery)(req))
			if err != nil {
				return nil, err
			}
			count, truncated, err := h.query.Count(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			return &countRes{Count: count, Truncated: truncated}, nil
		},
	})

	route.Register(r, route.Route[exportReq, exportRes]{
		Method: http.MethodGet, Path: prefix + "/audit-logs/export", OperationID: "exportOrganizationAuditLogs",
		Description: "Export the newest audit logs matching the filters as a JSON or CSV file. The file stops at 10,000 logs.",
		Tags:        []string{"Audit Logs"}, RateLimit: auditLogExportLimit, Auth: readAuth,
		Validate: validateExport, Handler: h.export,
	})
	route.Register(r, route.Route[route.Empty, storageStatusRes]{
		Method: http.MethodGet, Path: prefix + "/audit-logs/postgres-storage-status", OperationID: "getOrganizationAuditLogPostgresStorageStatus",
		Description: "Get the PostgreSQL audit log storage status for an organization",
		Tags:        []string{"Audit Logs"}, RateLimit: route.ReadLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: h.storageStatus,
	})
	// TODO(port): ai - the AI filter needs the organization's AI model, which is not ported.
	route.Register(r, route.Route[route.Empty, route.Empty]{
		Method: http.MethodPost, Path: prefix + "/audit-logs/generate-filter", OperationID: "generateOrganizationAuditLogFilter",
		Tags: []string{"Audit Logs"}, Hidden: true, RateLimit: aiPromptLimit, Auth: route.Auth(auth.AuthModeJWT),
		Handler: func(context.Context, *route.Empty) (*route.Empty, error) {
			return nil, notImplemented("Generating an audit log filter")
		},
	})
}

// RegisterDeprecatedProject registers the deprecated project route; prefix is /api/v1/workspace.
func (h *Handler) RegisterDeprecatedProject(r *route.Router, prefix string) {
	route.Register(r, route.Route[projectListReq, projectListRes]{
		Method: http.MethodGet, Path: prefix + "/{workspaceId}/audit-logs", OperationID: "listProjectAuditLogsDeprecated",
		Description: "Return audit logs", Hidden: true, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *projectListReq) (*projectListRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			// One event type, not a list.
			if req.EventType != "" && !auditlog.EventType(req.EventType).IsKnown() {
				return nil, errutil.Invalid("Invalid event type", "eventType")
			}
			in, err := h.readInput(&filterQuery{
				ProjectID: strings.TrimSpace(req.WorkspaceID), EventType: req.EventType, UserAgentType: req.UserAgentType,
				StartDate: req.StartDate, EndDate: req.EndDate, Actor: req.Actor, ActorType: req.ActorType,
			})
			if err != nil {
				return nil, err
			}
			logs, err := h.query.List(ctx, actor, in, models.Page{Limit: req.Limit, Offset: req.Offset})
			if err != nil {
				return nil, err
			}
			res := &projectListRes{AuditLogs: make([]classlessLogItem, len(logs))}
			for i, log := range logs {
				res.AuditLogs[i] = classlessLogItem{
					logRow: toLogRow(log),
					Event:  classlessEvent{Type: log.EventType, Metadata: log.EventMetadata},
					Actor:  logActor{Type: log.Actor, Metadata: log.ActorMetadata},
				}
			}
			return res, nil
		},
	})
}
