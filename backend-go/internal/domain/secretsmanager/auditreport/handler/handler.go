// Package handler declares the secrets audit report routes under /api/v1/insights.
package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/models"
	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/service"
	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/store"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
	now   func() time.Time
}

func New(svc *service.Service, auditLog AuditLog) *Handler {
	return &Handler{svc: svc, audit: auditLog, now: time.Now}
}

var userAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)

type configJSON struct {
	Type   string         `json:"type"`
	Inputs map[string]any `json:"inputs"`
}

type resultJSON struct {
	Type      string  `json:"type"`
	RowCount  float64 `json:"rowCount"`
	Truncated bool    `json:"truncated"`
}

// reportFields are the fields AuditReportSchema and OrgAuditReportSchema share.
type reportFields struct {
	RequestedByUserID *string      `json:"requestedByUserId"`
	Status            string       `json:"status"`
	ReportConfigs     []configJSON `json:"reportConfigs"`
	EmailRecipients   []string     `json:"emailRecipients"`
	ResultSummary     []resultJSON `json:"resultSummary"`
	ErrorMessage      *string      `json:"errorMessage"`
	CreatedAt         time.Time    `json:"createdAt"`
	UpdatedAt         time.Time    `json:"updatedAt"`
}

type projectReportJSON struct {
	ID        string `json:"id"`
	ProjectID string `json:"projectId"`
	reportFields
}

type orgReportJSON struct {
	ID    string `json:"id"`
	OrgID string `json:"orgId"`
	reportFields
}

func fields(r *models.Report) reportFields {
	out := reportFields{
		RequestedByUserID: r.RequestedByUserID, Status: string(r.Status), EmailRecipients: r.EmailRecipients,
		ErrorMessage: r.ErrorMessage, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		ReportConfigs: make([]configJSON, 0, len(r.Configs)),
	}
	for _, c := range r.Configs {
		inputs := c.Inputs
		if inputs == nil {
			inputs = map[string]any{}
		}
		out.ReportConfigs = append(out.ReportConfigs, configJSON{Type: string(c.Type), Inputs: inputs})
	}
	if r.ResultSummary != nil {
		out.ResultSummary = make([]resultJSON, 0, len(r.ResultSummary))
		for _, e := range r.ResultSummary {
			out.ResultSummary = append(out.ResultSummary, resultJSON{Type: string(e.Type), RowCount: e.RowCount, Truncated: e.Truncated})
		}
	}
	return out
}

func projectReport(r *models.Report) *projectReportJSON {
	return &projectReportJSON{ID: r.ID, ProjectID: *r.ProjectID, reportFields: fields(r)}
}

func orgReport(r *models.Report) *orgReportJSON {
	return &orgReportJSON{ID: r.ID, OrgID: *r.OrgID, reportFields: fields(r)}
}

type requestedReport struct {
	Type   *string         `json:"type" validate:"required"`
	Inputs json.RawMessage `json:"inputs"`
}

// parseReports applies the request's discriminated union: each type's inputs schema.
func parseReports(reports []requestedReport, allowed []models.Type, now time.Time) ([]models.Config, error) {
	requested := make([]models.RequestedConfig, 0, len(reports))
	for i, r := range reports {
		rc := models.RequestedConfig{Type: *r.Type}
		if len(r.Inputs) > 0 {
			if err := json.Unmarshal(r.Inputs, &rc.Inputs); err != nil || rc.Inputs == nil {
				return nil, errutil.Invalid("Expected object, received "+jsonKind(r.Inputs), "reports", i, "inputs")
			}
		}
		requested = append(requested, rc)
	}
	configs, err := models.ParseConfigs(requested, allowed, now)
	var inputErr *models.InputError
	if errors.As(err, &inputErr) {
		return nil, errutil.Invalid(inputErr.Message, inputErr.Path...)
	}
	return configs, err
}

func jsonKind(raw json.RawMessage) string {
	switch s := strings.TrimSpace(string(raw)); {
	case s == "null":
		return "null"
	case strings.HasPrefix(s, "["):
		return "array"
	case strings.HasPrefix(s, `"`):
		return "string"
	case s == "true" || s == "false":
		return "boolean"
	}
	return "number"
}

func trimAll(emails []string) []string {
	out := make([]string, 0, len(emails))
	for _, e := range emails {
		out = append(out, strings.TrimSpace(e))
	}
	return out
}

type projectReq struct {
	ProjectID string `path:"projectId"`
}

func (r projectReq) projectID() string { return strings.TrimSpace(r.ProjectID) }

type createProjectReq struct {
	ProjectID string `path:"projectId"`
	Body      struct {
		Reports         []requestedReport `json:"reports" validate:"required,min=1,dive"`
		EmailRecipients []string          `json:"emailRecipients" validate:"omitempty,dive,email"`
	}
}

type createOrgReq struct {
	Body struct {
		Reports         []requestedReport `json:"reports" validate:"required,min=1,max=5,dive"`
		EmailRecipients []string          `json:"emailRecipients" validate:"omitempty,max=20"`
	}
}

type listProjectReq struct {
	ProjectID string `path:"projectId"`
	Offset    int    `query:"offset" default:"0" validate:"min=0"`
	Limit     int    `query:"limit" default:"10" validate:"min=1,max=100"`
}

type listOrgReq struct {
	Offset int `query:"offset" default:"0" validate:"min=0,max=10000"`
	Limit  int `query:"limit" default:"10" validate:"min=1,max=100"`
}

type projectReportReq struct {
	ProjectID string `path:"projectId"`
	ReportID  string `path:"reportId" validate:"uuid"`
}

type orgReportReq struct {
	ReportID string `path:"reportId" validate:"uuid"`
}

type projectListRes struct {
	Reports    []projectReportJSON `json:"reports"`
	TotalCount int                 `json:"totalCount"`
}

type orgListRes struct {
	Reports    []orgReportJSON `json:"reports"`
	TotalCount int             `json:"totalCount"`
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, projectID string, typ audit.EventType, metadata any) {
	h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: projectID, Event: audit.Event{Type: typ, Metadata: metadata}})
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[createOrgReq, orgReportJSON]{
		Method: http.MethodPost, Path: "/secrets/reports", OperationID: "createOrgSecretsAuditReport", Hidden: true,
		RateLimit: route.WriteLimit, Auth: userAuth,
		Validate: func(_ context.Context, req *createOrgReq) error {
			for i, e := range req.Body.EmailRecipients {
				if e = strings.TrimSpace(e); len(e) > 255 || !looksLikeEmail(e) {
					return errutil.Invalid("Invalid email", "emailRecipients", i)
				}
			}
			return nil
		},
		Handler: func(ctx context.Context, req *createOrgReq) (*orgReportJSON, error) {
			configs, err := parseReports(req.Body.Reports, models.OrgTypes, h.now())
			if err != nil {
				return nil, err
			}
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			report, err := h.svc.RequestOrgReport(ctx, actor, configs, trimAll(req.Body.EmailRecipients))
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, "", audit.EventTypeCreateOrgAuditReport, audit.CreateOrgAuditReportEventMetadata{
				AuditReportID: report.ID, ReportTypes: report.Types(), RecipientCount: len(report.EmailRecipients)})
			return orgReport(report), nil
		},
	})

	route.Register(r, route.Route[listOrgReq, orgListRes]{
		Method: http.MethodGet, Path: "/secrets/reports", OperationID: "listOrgSecretsAuditReports", Hidden: true,
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *listOrgReq) (*orgListRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			list, err := h.svc.ListOrgReports(ctx, actor, store.Page{Offset: req.Offset, Limit: req.Limit})
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, "", audit.EventTypeGetOrgAuditReports, audit.GetOrgAuditReportsEventMetadata{Offset: req.Offset, Limit: req.Limit})
			out := &orgListRes{Reports: make([]orgReportJSON, 0, len(list.Reports)), TotalCount: list.TotalCount}
			for i := range list.Reports {
				out.Reports = append(out.Reports, *orgReport(&list.Reports[i]))
			}
			return out, nil
		},
	})

	route.Register(r, route.Route[orgReportReq, orgReportJSON]{
		Method: http.MethodDelete, Path: "/secrets/reports/{reportId}", OperationID: "deleteOrgSecretsAuditReport", Hidden: true,
		RateLimit: route.WriteLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *orgReportReq) (*orgReportJSON, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			report, err := h.svc.DeleteOrgReport(ctx, actor, req.ReportID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, "", audit.EventTypeDeleteOrgAuditReport, audit.DeleteOrgAuditReportEventMetadata{AuditReportID: report.ID})
			return orgReport(report), nil
		},
	})

	route.Register(r, route.Route[createProjectReq, projectReportJSON]{
		Method: http.MethodPost, Path: "/{projectId}/secrets/reports", OperationID: "createProjectSecretsAuditReport", Hidden: true,
		RateLimit: route.WriteLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *createProjectReq) (*projectReportJSON, error) {
			configs, err := parseReports(req.Body.Reports, models.ProjectTypes, h.now())
			if err != nil {
				return nil, err
			}
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			report, err := h.svc.RequestProjectReport(ctx, actor, projectReq{req.ProjectID}.projectID(), configs, req.Body.EmailRecipients)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, *report.ProjectID, audit.EventTypeCreateAuditReport, audit.CreateAuditReportEventMetadata{
				AuditReportID: report.ID, ProjectID: *report.ProjectID, ReportTypes: report.Types(), RecipientCount: len(report.EmailRecipients)})
			return projectReport(report), nil
		},
	})

	route.Register(r, route.Route[listProjectReq, projectListRes]{
		Method: http.MethodGet, Path: "/{projectId}/secrets/reports", OperationID: "listProjectSecretsAuditReports", Hidden: true,
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *listProjectReq) (*projectListRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID := projectReq{req.ProjectID}.projectID()
			list, err := h.svc.ListProjectReports(ctx, actor, projectID, store.Page{Offset: req.Offset, Limit: req.Limit})
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, projectID, audit.EventTypeGetAuditReports, audit.GetAuditReportsEventMetadata{ProjectID: projectID})
			out := &projectListRes{Reports: make([]projectReportJSON, 0, len(list.Reports)), TotalCount: list.TotalCount}
			for i := range list.Reports {
				out.Reports = append(out.Reports, *projectReport(&list.Reports[i]))
			}
			return out, nil
		},
	})

	route.Register(r, route.Route[projectReportReq, projectReportJSON]{
		Method: http.MethodGet, Path: "/{projectId}/secrets/reports/{reportId}", OperationID: "getProjectSecretsAuditReport", Hidden: true,
		RateLimit: route.ReadLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *projectReportReq) (*projectReportJSON, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			report, err := h.svc.GetProjectReport(ctx, actor, projectReq{req.ProjectID}.projectID(), req.ReportID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, *report.ProjectID, audit.EventTypeGetAuditReport, audit.GetAuditReportEventMetadata{AuditReportID: report.ID, ProjectID: *report.ProjectID})
			return projectReport(report), nil
		},
	})

	route.Register(r, route.Route[projectReportReq, projectReportJSON]{
		Method: http.MethodDelete, Path: "/{projectId}/secrets/reports/{reportId}", OperationID: "deleteProjectSecretsAuditReport", Hidden: true,
		RateLimit: route.WriteLimit, Auth: userAuth,
		Handler: func(ctx context.Context, req *projectReportReq) (*projectReportJSON, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			report, err := h.svc.DeleteProjectReport(ctx, actor, projectReq{req.ProjectID}.projectID(), req.ReportID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, *report.ProjectID, audit.EventTypeDeleteAuditReport, audit.DeleteAuditReportEventMetadata{AuditReportID: report.ID, ProjectID: *report.ProjectID})
			return projectReport(report), nil
		},
	})
}

// looksLikeEmail is the shape check of Zod's email(): one @ with text on both sides and a dotted domain.
func looksLikeEmail(s string) bool {
	local, domain, ok := strings.Cut(s, "@")
	return ok && local != "" && !strings.Contains(domain, "@") && strings.Contains(domain, ".") &&
		!strings.HasPrefix(domain, ".") && !strings.HasSuffix(domain, ".") && !strings.ContainsAny(s, " \t\r\n")
}
