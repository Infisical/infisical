package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type resourceView struct {
	ID           uuid.UUID `json:"id"`
	ExternalID   string    `json:"externalId"`
	Name         string    `json:"name"`
	DataSourceID uuid.UUID `json:"dataSourceId"`
	CreatedAt    time.Time `json:"createdAt"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

func toResourceView(r *models.Resource) resourceView {
	return resourceView{ID: r.ID, ExternalID: r.ExternalID, Name: r.Name, DataSourceID: r.DataSourceID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
}

type resourceSummaryView struct {
	resourceView
	LastScannedAt         *time.Time `json:"lastScannedAt"`
	LastScanStatus        *string    `json:"lastScanStatus"`
	LastScanStatusMessage *string    `json:"lastScanStatusMessage"`
	UnresolvedFindings    int        `json:"unresolvedFindings"`
}

type scanView struct {
	ID                uuid.UUID  `json:"id"`
	Status            string     `json:"status"`
	StatusMessage     *string    `json:"statusMessage"`
	Type              string     `json:"type"`
	ResourceID        uuid.UUID  `json:"resourceId"`
	CreatedAt         time.Time  `json:"createdAt"`
	StartedAt         *time.Time `json:"startedAt"`
	TriggeredByUserID *uuid.UUID `json:"triggeredByUserId"`
	CompletedAt       *time.Time `json:"completedAt"`
	Trigger           *string    `json:"trigger"`
}

func toScanView(s *models.ScanRecord) scanView {
	return scanView{ID: s.ID, Status: s.Status, StatusMessage: s.StatusMessage, Type: s.Type, ResourceID: s.ResourceID, CreatedAt: s.CreatedAt,
		StartedAt: s.StartedAt, TriggeredByUserID: s.TriggeredByUserID, CompletedAt: s.CompletedAt, Trigger: s.Trigger}
}

type scanWithFindingsView struct {
	scanView
	UnresolvedFindings int    `json:"unresolvedFindings"`
	ResolvedFindings   int    `json:"resolvedFindings"`
	ResourceName       string `json:"resourceName"`
}

type providerListReq struct {
	ProjectID *string `query:"projectId" doc:"The ID of the project to list Data Sources from."`
}

type dataSourceReq struct {
	DataSourceID uuid.UUID `path:"dataSourceId" doc:"The ID of the Data Source."`
}

type byNameReq struct {
	SourceName string  `path:"sourceName" doc:"The name of the Data Source to get."`
	ProjectID  *string `query:"projectId" doc:"The ID of the project the Data Source is located in."`
}

type resourcesDashboardReq struct {
	DataSourceID   uuid.UUID `path:"dataSourceId" doc:"The ID of the Data Source."`
	Search         *string   `query:"search" validate:"omitempty,max=255" doc:"Filter resources by name."`
	OrderBy        string    `query:"orderBy" default:"name" enum:"name,status,lastScanned" validate:"oneof=name status lastScanned" doc:"The field to order resources by."`
	OrderDirection string    `query:"orderDirection" default:"asc" enum:"asc,desc" validate:"oneof=asc desc" doc:"The direction to order resources in."`
	Offset         int       `query:"offset" default:"0" validate:"min=0" doc:"The number of resources to skip."`
	Limit          int       `query:"limit" default:"100" validate:"min=1,max=100" doc:"The number of resources to return."`
}

type dataSourceRes struct {
	DataSource dataSourceView `json:"dataSource"`
}

type resourcesRes struct {
	Resources []resourceView `json:"resources"`
}

type resourcesDashboardRes struct {
	Resources  []resourceSummaryView `json:"resources"`
	TotalCount int                   `json:"totalCount"`
}

type scansRes struct {
	Scans []scanView `json:"scans"`
}

type scansDashboardRes struct {
	Scans []scanWithFindingsView `json:"scans"`
}

func validateProjectID(projectID *string) error {
	if projectID != nil && strings.TrimSpace(*projectID) == "" {
		return errutil.Invalid("Project ID required", "projectId")
	}
	return nil
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, projectID string, typ auditlog.EventType, metadata map[string]any) {
	h.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: auditlog.Event{Type: typ, Metadata: metadata}})
}

// RegisterProvider declares the routes TS mounts once per data source type under
// /api/v2/secret-scanning/data-sources/<type>.
func (h *Handler) RegisterProvider(r *route.Router, typ models.Type) {
	name := typ.DisplayName()
	tags := []string{"Secret Scanning"}
	readAny := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	uiOnly := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)

	route.Register(r, route.Route[providerListReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "list" + name + "DataSources", Tags: tags, Hidden: true,
		Description: "List the " + name + " Data Sources for the specified project.",
		RateLimit:   route.ReadLimit, Auth: readAny,
		Validate: func(_ context.Context, req *providerListReq) error { return validateProjectID(req.ProjectID) },
		Handler: func(ctx context.Context, req *providerListReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, dataSources, err := h.svc.List(ctx, actor, projectRef(ctx, actor, req.ProjectID), typ)
			if err != nil {
				return nil, err
			}
			views := make([]dataSourceView, len(dataSources))
			ids := make([]uuid.UUID, len(dataSources))
			for i := range dataSources {
				views[i], ids[i] = toDataSourceView(&dataSources[i]), dataSources[i].ID
			}
			h.record(ctx, actor, projectID, auditlog.EventTypeSecretScanningDataSourceList, map[string]any{"type": typ, "count": len(ids), "dataSourceIds": ids})
			return &listRes{DataSources: views}, nil
		},
	})

	route.Register(r, route.Route[dataSourceReq, dataSourceRes]{
		Method: http.MethodGet, Path: "/{dataSourceId}", OperationID: "get" + name + "DataSource", Tags: tags, Hidden: true,
		Description: "Get the specified " + name + " Data Source by ID.",
		RateLimit:   route.ReadLimit, Auth: readAny,
		Handler: func(ctx context.Context, req *dataSourceReq) (*dataSourceRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ds, err := h.svc.Get(ctx, actor, typ, req.DataSourceID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, ds.ProjectID, auditlog.EventTypeSecretScanningDataSourceGet, map[string]any{"dataSourceId": ds.ID, "type": typ})
			return &dataSourceRes{DataSource: toDataSourceView(ds)}, nil
		},
	})

	route.Register(r, route.Route[byNameReq, dataSourceRes]{
		Method: http.MethodGet, Path: "/data-source-name/{sourceName}", OperationID: "get" + name + "DataSourceByName", Tags: tags, Hidden: true,
		Description: "Get the specified " + name + " Data Source by name and project ID.",
		RateLimit:   route.ReadLimit, Auth: readAny,
		Validate: func(_ context.Context, req *byNameReq) error {
			req.SourceName = strings.TrimSpace(req.SourceName)
			if req.SourceName == "" {
				return errutil.Invalid("Data Source name required", "sourceName")
			}
			return validateProjectID(req.ProjectID)
		},
		Handler: func(ctx context.Context, req *byNameReq) (*dataSourceRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, ds, err := h.svc.GetByName(ctx, actor, projectRef(ctx, actor, req.ProjectID), typ, req.SourceName)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, projectID, auditlog.EventTypeSecretScanningDataSourceGet, map[string]any{"dataSourceId": ds.ID, "type": typ})
			return &dataSourceRes{DataSource: toDataSourceView(ds)}, nil
		},
	})

	route.Register(r, route.Route[dataSourceReq, resourcesRes]{
		Method: http.MethodGet, Path: "/{dataSourceId}/resources", OperationID: "list" + name + "DataSourceResources", Tags: tags, Hidden: true,
		Description: "Get the resources associated with the specified " + name + " Data Source by ID.",
		RateLimit:   route.ReadLimit, Auth: readAny,
		Handler: func(ctx context.Context, req *dataSourceReq) (*resourcesRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, resources, err := h.svc.ListResources(ctx, actor, typ, req.DataSourceID)
			if err != nil {
				return nil, err
			}
			views := make([]resourceView, len(resources))
			ids := make([]uuid.UUID, len(resources))
			for i := range resources {
				views[i], ids[i] = toResourceView(&resources[i]), resources[i].ID
			}
			h.record(ctx, actor, projectID, auditlog.EventTypeSecretScanningResourceList,
				map[string]any{"dataSourceId": req.DataSourceID, "type": typ, "resourceIds": ids, "count": len(ids)})
			return &resourcesRes{Resources: views}, nil
		},
	})

	route.Register(r, route.Route[dataSourceReq, scansRes]{
		Method: http.MethodGet, Path: "/{dataSourceId}/scans", OperationID: "list" + name + "DataSourceScans", Tags: tags, Hidden: true,
		Description: "Get the scans associated with the specified " + name + " Data Source by ID.",
		RateLimit:   route.ReadLimit, Auth: readAny,
		Handler: func(ctx context.Context, req *dataSourceReq) (*scansRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, scans, err := h.svc.ListScans(ctx, actor, typ, req.DataSourceID)
			if err != nil {
				return nil, err
			}
			views := make([]scanView, len(scans))
			for i := range scans {
				views[i] = toScanView(&scans[i])
			}
			h.record(ctx, actor, projectID, auditlog.EventTypeSecretScanningScanList, map[string]any{"dataSourceId": req.DataSourceID, "type": typ, "count": len(views)})
			return &scansRes{Scans: views}, nil
		},
	})

	route.Register(r, route.Route[resourcesDashboardReq, resourcesDashboardRes]{
		Method: http.MethodGet, Path: "/{dataSourceId}/resources-dashboard", OperationID: "list" + name + "DataSourceResourcesDashboard", Tags: tags,
		RateLimit: route.ReadLimit, Auth: uiOnly,
		Handler: func(ctx context.Context, req *resourcesDashboardReq) (*resourcesDashboardRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			filter := models.ResourceFilter{OrderBy: models.ResourceOrderBy(req.OrderBy), Descending: req.OrderDirection == "desc", Offset: req.Offset, Limit: req.Limit}
			if req.Search != nil {
				filter.Search = strings.TrimSpace(*req.Search)
			}
			projectID, resources, total, err := h.svc.ListResourceSummaries(ctx, actor, typ, req.DataSourceID, filter)
			if err != nil {
				return nil, err
			}
			views := make([]resourceSummaryView, len(resources))
			ids := make([]uuid.UUID, len(resources))
			for i := range resources {
				r := &resources[i]
				views[i] = resourceSummaryView{resourceView: toResourceView(&r.Resource), LastScannedAt: r.LastScannedAt, LastScanStatus: r.LastScanStatus,
					LastScanStatusMessage: r.LastScanStatusMessage, UnresolvedFindings: r.UnresolvedFindings}
				ids[i] = r.ID
			}
			h.record(ctx, actor, projectID, auditlog.EventTypeSecretScanningResourceList,
				map[string]any{"dataSourceId": req.DataSourceID, "type": typ, "resourceIds": ids, "count": len(ids)})
			return &resourcesDashboardRes{Resources: views, TotalCount: total}, nil
		},
	})

	route.Register(r, route.Route[dataSourceReq, scansDashboardRes]{
		Method: http.MethodGet, Path: "/{dataSourceId}/scans-dashboard", OperationID: "list" + name + "DataSourceScansDashboard", Tags: tags,
		RateLimit: route.ReadLimit, Auth: uiOnly,
		Handler: func(ctx context.Context, req *dataSourceReq) (*scansDashboardRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, scans, err := h.svc.ListScansWithFindings(ctx, actor, typ, req.DataSourceID)
			if err != nil {
				return nil, err
			}
			views := make([]scanWithFindingsView, len(scans))
			for i := range scans {
				s := &scans[i]
				views[i] = scanWithFindingsView{scanView: toScanView(&s.ScanRecord), UnresolvedFindings: s.UnresolvedFindings,
					ResolvedFindings: s.ResolvedFindings, ResourceName: s.ResourceName}
			}
			h.record(ctx, actor, projectID, auditlog.EventTypeSecretScanningScanList, map[string]any{"dataSourceId": req.DataSourceID, "type": typ, "count": len(views)})
			return &scansDashboardRes{Scans: views}, nil
		},
	})
}

type removeResourceReq struct {
	DataSourceID uuid.UUID `path:"dataSourceId" doc:"The ID of the Data Source to remove the resource from."`
	ResourceID   uuid.UUID `path:"resourceId" doc:"The ID of the resource to remove."`
}

type resourceRes struct {
	Resource resourceView `json:"resource"`
}

// RegisterProviderWrites declares the routes that change a data source of one type.
func (h *Handler) RegisterProviderWrites(r *route.Router, typ models.Type) {
	name := typ.DisplayName()
	tags := []string{"Secret Scanning"}
	writeAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[dataSourceReq, dataSourceRes]{
		Method: http.MethodDelete, Path: "/{dataSourceId}", OperationID: "delete" + name + "DataSource", Tags: tags, Hidden: true,
		Description: "Delete the specified " + name + " Data Source.",
		RateLimit:   route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *dataSourceReq) (*dataSourceRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			ds, err := h.svc.Delete(ctx, actor, typ, req.DataSourceID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, ds.ProjectID, auditlog.EventTypeSecretScanningDataSourceDelete, map[string]any{"type": typ, "dataSourceId": req.DataSourceID})
			return &dataSourceRes{DataSource: toDataSourceView(ds)}, nil
		},
	})

	route.Register(r, route.Route[removeResourceReq, resourceRes]{
		Method: http.MethodDelete, Path: "/{dataSourceId}/resources/{resourceId}", OperationID: "remove" + name + "DataSourceResource", Tags: tags, Hidden: true,
		Description: "Remove a resource from the specified " + name + " Data Source, deleting its scans and the places its findings were found. A finding found only there is deleted too.",
		RateLimit:   route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *removeResourceReq) (*resourceRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			removed, err := h.svc.RemoveResource(ctx, actor, typ, req.DataSourceID, req.ResourceID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, removed.ProjectID, auditlog.EventTypeSecretScanningResourceRemove, map[string]any{"type": typ, "dataSourceId": req.DataSourceID,
				"dataSourceName": removed.DataSourceName, "resourceId": removed.Resource.ID, "resourceName": removed.Resource.Name})
			return &resourceRes{Resource: toResourceView(&removed.Resource)}, nil
		},
	})
}
