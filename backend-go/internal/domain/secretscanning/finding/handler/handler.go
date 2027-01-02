// Package handler exposes Secret Scanning findings over HTTP.
// Spec: backend/src/ee/routes/v2/secret-scanning-v2-routers/secret-scanning-v2-router.ts (/findings,
// /unresolved-findings-count).
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/finding/models"
	"github.com/infisical/api/internal/domain/secretscanning/finding/service"
	instancemodels "github.com/infisical/api/internal/domain/secretscanning/instance/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
}

func New(svc *service.Service, audit AuditLog) *Handler { return &Handler{svc: svc, audit: audit} }

type (
	resourceView struct {
		ID             uuid.UUID `json:"id"`
		Name           string    `json:"name"`
		DataSourceID   uuid.UUID `json:"dataSourceId"`
		DataSourceName string    `json:"dataSourceName"`
		DataSourceType string    `json:"dataSourceType"`
		LocationCount  int       `json:"locationCount"`
	}
	findingView struct {
		ID              uuid.UUID      `json:"id"`
		Rule            string         `json:"rule"`
		Severity        string         `json:"severity"`
		Status          string         `json:"status"`
		TriageComment   *string        `json:"triageComment"`
		Fingerprint     string         `json:"fingerprint"`
		ScanID          uuid.UUID      `json:"scanId"`
		CreatedAt       time.Time      `json:"createdAt"`
		UpdatedAt       time.Time      `json:"updatedAt"`
		ResourceID      uuid.UUID      `json:"resourceId"`
		Confidence      *string        `json:"confidence"`
		TriagedByUserID *uuid.UUID     `json:"triagedByUserId"`
		TriagedAt       *time.Time     `json:"triagedAt"`
		ResolvedAt      *time.Time     `json:"resolvedAt"`
		LastDetectedAt  time.Time      `json:"lastDetectedAt"`
		CreatedByScanID *uuid.UUID     `json:"createdByScanId"`
		ProjectID       string         `json:"projectId"`
		DataSourceID    uuid.UUID      `json:"dataSourceId"`
		DataSourceName  string         `json:"dataSourceName"`
		DataSourceType  string         `json:"dataSourceType"`
		ResourceName    string         `json:"resourceName"`
		LocationCount   int            `json:"locationCount"`
		Resources       []resourceView `json:"resources"`
		Details         models.Details `json:"details"`
	}
	locationView struct {
		ID           uuid.UUID      `json:"id"`
		FindingID    uuid.UUID      `json:"findingId"`
		ResourceID   uuid.UUID      `json:"resourceId"`
		ScanID       uuid.UUID      `json:"scanId"`
		Fingerprint  string         `json:"fingerprint"`
		Rule         string         `json:"rule"`
		Details      models.Details `json:"details"`
		CreatedAt    time.Time      `json:"createdAt"`
		ResourceName string         `json:"resourceName"`
	}
)

func toFindingView(f *models.FindingDetails) findingView {
	resources := make([]resourceView, len(f.Resources))
	for i, r := range f.Resources {
		resources[i] = resourceView(r)
	}
	return findingView{
		ID: f.ID, Rule: f.Rule, Severity: f.Severity, Status: f.Status, TriageComment: f.TriageComment,
		Fingerprint: f.Fingerprint, ScanID: f.ScanID, CreatedAt: f.CreatedAt, UpdatedAt: f.UpdatedAt,
		ResourceID: f.ResourceID, Confidence: f.Confidence, TriagedByUserID: f.TriagedByUserID, TriagedAt: f.TriagedAt,
		ResolvedAt: f.ResolvedAt, LastDetectedAt: f.LastDetectedAt, CreatedByScanID: f.CreatedByScanID,
		ProjectID: f.ProjectID, DataSourceID: f.DataSourceID, DataSourceName: f.DataSourceName,
		DataSourceType: f.DataSourceType, ResourceName: f.ResourceName, LocationCount: f.LocationCount,
		Resources: resources, Details: models.ParseDetails(f.Details),
	}
}

type idName struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
}

func resourceNames(f *models.FindingDetails, only *uuid.UUID) []idName {
	out := []idName{}
	for _, r := range f.Resources {
		if only == nil || r.ID == *only {
			out = append(out, idName{ID: r.ID, Name: r.Name})
		}
	}
	return out
}

// nullishString is an optional body field that may also be null; present tells the two apart.
type nullishString struct {
	present bool
	value   *string
}

func (n *nullishString) UnmarshalJSON(b []byte) error {
	n.present = true
	return json.Unmarshal(b, &n.value)
}

type triageBody struct {
	Status        *string       `json:"status,omitempty" enum:"resolved,unresolved,false-positive,ignore" validate:"omitempty,oneof=resolved unresolved false-positive ignore" doc:"The updated status of the specified Secret Scanning Finding."`
	TriageComment nullishString `json:"triageComment,omitempty" doc:"The updated triage comment of the specified Secret Scanning Finding."`
}

func (b triageBody) triage() (models.Triage, error) {
	t := models.Triage{Status: b.Status, TriageCommentSet: b.TriageComment.present}
	if v := b.TriageComment.value; v != nil {
		trimmed := strings.TrimSpace(*v)
		if len(trimmed) > models.MaxTriageCommentLength {
			return t, errutil.Invalid("String must contain at most 1024 character(s)", "triageComment")
		}
		t.TriageComment = &trimmed
	}
	return t, nil
}

func (b triageBody) auditMetadata(findingID string, f *models.FindingDetails) map[string]any {
	m := map[string]any{
		"findingId": findingID, "findingRule": f.Rule, "resourceId": f.ResourceID, "resourceName": f.ResourceName,
		"resources": resourceNames(f, nil),
	}
	if b.Status != nil {
		m["status"] = *b.Status
	}
	if b.TriageComment.present {
		m["triageComment"] = b.TriageComment.value
		if b.TriageComment.value != nil {
			m["triageComment"] = strings.TrimSpace(*b.TriageComment.value)
		}
	}
	return m
}

func projectRef(ctx context.Context, actor *auth.Identity, explicit *string) service.ProjectRef {
	ref := service.ProjectRef{}
	if explicit != nil {
		ref.Explicit = strings.TrimSpace(*explicit)
	}
	if cookie, err := route.Request(ctx).Cookie(instancemodels.ActiveProjectCookieName(actor.OrgID.String())); err == nil {
		ref.Cookie = cookie.Value
	}
	return ref
}

func validateProjectID(projectID *string) error {
	if projectID != nil && strings.TrimSpace(*projectID) == "" {
		return errutil.Invalid("Project ID required", "projectId")
	}
	return nil
}

func parseUUID(field string, value *string) (*uuid.UUID, error) {
	if value == nil {
		return nil, nil
	}
	id, err := uuid.Parse(strings.TrimSpace(*value))
	if err != nil {
		return nil, errutil.Invalid("Invalid uuid", field)
	}
	return &id, nil
}

type (
	listReq struct {
		ProjectID      *string `query:"projectId" doc:"The ID of the project to list Secret Scanning Findings from."`
		Status         *string `query:"status" enum:"resolved,unresolved,false-positive,ignore" validate:"omitempty,oneof=resolved unresolved false-positive ignore" doc:"The status to filter Secret Scanning Findings by."`
		DataSourceID   *string `query:"dataSourceId" doc:"The ID of the Data Source to filter Secret Scanning Findings by."`
		ResourceID     *string `query:"resourceId" doc:"The ID of the Resource to filter Secret Scanning Findings by."`
		ScanID         *string `query:"scanId" doc:"The ID of the Scan to filter Secret Scanning Findings by."`
		OrderBy        string  `query:"orderBy" default:"lastDetectedAt" enum:"lastDetectedAt,createdAt,rule,resourceName,author,status,locationCount" validate:"oneof=lastDetectedAt createdAt rule resourceName author status locationCount" doc:"The field to order Secret Scanning Findings by."`
		OrderDirection string  `query:"orderDirection" default:"desc" enum:"asc,desc" validate:"oneof=asc desc" doc:"The direction to order Secret Scanning Findings in."`
		Offset         int     `query:"offset" default:"0" validate:"min=0" doc:"The number of Secret Scanning Findings to skip."`
		Limit          int     `query:"limit" default:"100" validate:"min=1,max=100" doc:"The number of Secret Scanning Findings to return."`
	}
	listRes struct {
		Findings   []findingView `json:"findings"`
		TotalCount int           `json:"totalCount"`
	}

	locationsReq struct {
		FindingID  string  `path:"findingId" validate:"required,uuid" doc:"The ID of the Secret Scanning Finding to list the locations of."`
		ResourceID *string `query:"resourceId" doc:"The ID of the Resource to list locations in."`
		Offset     int     `query:"offset" default:"0" validate:"min=0" doc:"The number of locations to skip."`
		Limit      int     `query:"limit" default:"100" validate:"min=1,max=100" doc:"The number of locations to return."`
	}
	locationsRes struct {
		Locations  []locationView `json:"locations"`
		TotalCount int            `json:"totalCount"`
	}

	updateReq struct {
		FindingID string `path:"findingId" validate:"required" doc:"The ID of the Secret Scanning Finding to update."`
		Body      triageBody
	}
	updateRes struct {
		Finding findingView `json:"finding"`
	}

	batchItem struct {
		FindingID string `json:"findingId" validate:"required" doc:"The ID of the Secret Scanning Finding to update."`
		triageBody
	}
	batchReq struct {
		Body []batchItem `validate:"max=500,dive"`
	}
	batchRes struct {
		Findings []findingView `json:"findings"`
	}

	countReq struct {
		ProjectID *string `query:"projectId" doc:"The ID of the project to count unresolved Secret Scanning Findings in."`
	}
	countRes struct {
		UnresolvedFindings int `json:"unresolvedFindings"`
	}
)

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[listReq, listRes]{
		Method:      http.MethodGet,
		Path:        "/findings",
		OperationID: "listSecretScanningFindings",
		Tags:        []string{"Secret Scanning"},
		Description: "List all the Secret Scanning Findings for the specified project.",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *listReq) error {
			return validateProjectID(req.ProjectID)
		},
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			filter := models.ListFilter{Status: req.Status, OrderBy: req.OrderBy, Descending: req.OrderDirection == "desc",
				Offset: req.Offset, Limit: req.Limit}
			if filter.DataSourceID, err = parseUUID("dataSourceId", req.DataSourceID); err != nil {
				return nil, err
			}
			if filter.ResourceID, err = parseUUID("resourceId", req.ResourceID); err != nil {
				return nil, err
			}
			if filter.ScanID, err = parseUUID("scanId", req.ScanID); err != nil {
				return nil, err
			}
			projectID, found, total, err := h.svc.List(ctx, actor, projectRef(ctx, actor, req.ProjectID), filter)
			if err != nil {
				return nil, err
			}
			views := make([]findingView, len(found))
			findingIDs := make([]uuid.UUID, len(found))
			for i := range found {
				views[i], findingIDs[i] = toFindingView(&found[i]), found[i].ID
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: auditlog.Event{
				Type: auditlog.EventTypeSecretScanningFindingList, Metadata: map[string]any{"findingIds": findingIDs, "count": len(found)},
			}})
			return &listRes{Findings: views, TotalCount: total}, nil
		},
	})

	route.Register(r, route.Route[locationsReq, locationsRes]{
		Method:      http.MethodGet,
		Path:        "/findings/{findingId}/locations",
		OperationID: "listSecretScanningFindingLocations",
		Tags:        []string{"Secret Scanning"},
		Description: "List the places the specified Secret Scanning Finding's secret was found.",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *locationsReq) (*locationsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			resourceID, err := parseUUID("resourceId", req.ResourceID)
			if err != nil {
				return nil, err
			}
			finding, locations, total, err := h.svc.ListLocations(ctx, actor, req.FindingID,
				models.LocationFilter{ResourceID: resourceID, Offset: req.Offset, Limit: req.Limit})
			if err != nil {
				return nil, err
			}
			views := make([]locationView, len(locations))
			for i, l := range locations {
				views[i] = locationView{ID: l.ID, FindingID: l.FindingID, ResourceID: l.ResourceID, ScanID: l.ScanID,
					Fingerprint: l.Fingerprint, Rule: l.Rule, Details: models.ParseDetails(l.Details), CreatedAt: l.CreatedAt,
					ResourceName: l.ResourceName}
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: finding.ProjectID, Event: auditlog.Event{
				Type: auditlog.EventTypeSecretScanningFindingLocationList, Metadata: map[string]any{
					"findingId": req.FindingID, "findingRule": finding.Rule, "resourceId": finding.ResourceID,
					"resourceName": finding.ResourceName, "resources": resourceNames(finding, resourceID), "count": len(locations),
				},
			}})
			return &locationsRes{Locations: views, TotalCount: total}, nil
		},
	})

	route.Register(r, route.Route[updateReq, updateRes]{
		Method:      http.MethodPatch,
		Path:        "/findings/{findingId}",
		OperationID: "updateSecretScanningFinding",
		Tags:        []string{"Secret Scanning"},
		Description: "Update the specified Secret Scanning Finding.",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *updateReq) error {
			if strings.TrimSpace(req.FindingID) == "" {
				return errutil.Invalid("Finding ID required", "findingId")
			}
			_, err := req.Body.triage()
			return err
		},
		Handler: func(ctx context.Context, req *updateReq) (*updateRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			findingID := strings.TrimSpace(req.FindingID)
			updated, err := h.update(ctx, actor, findingID, req.Body)
			if err != nil {
				return nil, err
			}
			return &updateRes{Finding: toFindingView(updated.Finding)}, nil
		},
	})

	route.Register(r, route.Route[batchReq, batchRes]{
		Method:      http.MethodPatch,
		Path:        "/findings",
		OperationID: "updateSecretScanningFindingsBatch",
		Tags:        []string{"Secret Scanning"},
		Description: "Update one or more Secret Scanning Findings in a batch.",
		Hidden:      true,
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *batchReq) error {
			for i, item := range req.Body {
				if strings.TrimSpace(item.FindingID) == "" {
					return errutil.Invalid("Finding ID required", i, "findingId")
				}
				if _, err := item.triage(); err != nil {
					return errutil.Invalid("String must contain at most 1024 character(s)", i, "triageComment")
				}
			}
			return nil
		},
		Handler: func(ctx context.Context, req *batchReq) (*batchRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			// Each update stands alone, as in TS where they run concurrently: one failing doesn't undo the others.
			views := make([]findingView, 0, len(req.Body))
			var firstErr error
			for _, item := range req.Body {
				updated, err := h.update(ctx, actor, strings.TrimSpace(item.FindingID), item.triageBody)
				if err != nil {
					if firstErr == nil {
						firstErr = err
					}
					continue
				}
				views = append(views, toFindingView(updated.Finding))
			}
			if firstErr != nil {
				return nil, firstErr
			}
			return &batchRes{Findings: views}, nil
		},
	})

	route.Register(r, route.Route[countReq, countRes]{
		Method:      http.MethodGet,
		Path:        "/unresolved-findings-count",
		OperationID: "getSecretScanningUnresolvedFindingsCount",
		Tags:        []string{"Secret Scanning"},
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *countReq) error {
			return validateProjectID(req.ProjectID)
		},
		Handler: func(ctx context.Context, req *countReq) (*countRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			_, n, err := h.svc.UnresolvedCount(ctx, actor, projectRef(ctx, actor, req.ProjectID))
			if err != nil {
				return nil, err
			}
			return &countRes{UnresolvedFindings: n}, nil
		},
	})
}

func (h *Handler) update(ctx context.Context, actor *auth.Identity, findingID string, body triageBody) (*service.Updated, error) {
	triage, err := body.triage()
	if err != nil {
		return nil, err
	}
	updated, err := h.svc.Update(ctx, actor, findingID, triage)
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: updated.ProjectID, Event: auditlog.Event{
		Type: auditlog.EventTypeSecretScanningFindingUpdate, Metadata: body.auditMetadata(findingID, updated.Finding),
	}})
	return updated, nil
}
