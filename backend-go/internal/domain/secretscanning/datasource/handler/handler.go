package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/datasource/models"
	"github.com/infisical/api/internal/domain/secretscanning/datasource/service"
	instancemodels "github.com/infisical/api/internal/domain/secretscanning/instance/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Auditor interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit Auditor
}

func New(svc *service.Service, audit Auditor) *Handler { return &Handler{svc: svc, audit: audit} }

type optionView struct {
	Name       string      `json:"name"`
	Type       models.Type `json:"type"`
	Connection string      `json:"connection"`
}

type connectionView struct {
	App  string    `json:"app"`
	Name string    `json:"name"`
	ID   uuid.UUID `json:"id"`
}

type dataSourceView struct {
	ID                      uuid.UUID       `json:"id"`
	ExternalID              *string         `json:"externalId"`
	Name                    string          `json:"name"`
	Description             *string         `json:"description"`
	Type                    models.Type     `json:"type"`
	Config                  map[string]any  `json:"config"`
	ConnectionID            *uuid.UUID      `json:"connectionId"`
	Connection              *connectionView `json:"connection"`
	IsAutoScanEnabled       *bool           `json:"isAutoScanEnabled"`
	ProjectID               string          `json:"projectId"`
	CreatedAt               time.Time       `json:"createdAt"`
	UpdatedAt               time.Time       `json:"updatedAt"`
	IsDisconnected          bool            `json:"isDisconnected"`
	IsHistoricalScanEnabled bool            `json:"isHistoricalScanEnabled"`
	IsScanNewCommitsEnabled bool            `json:"isScanNewCommitsEnabled"`
	IsDiscoveryEnabled      bool            `json:"isDiscoveryEnabled"`
}

type dashboardView struct {
	dataSourceView
	LastScannedAt         *time.Time `json:"lastScannedAt"`
	LastScanStatus        *string    `json:"lastScanStatus"`
	LastScanStatusMessage *string    `json:"lastScanStatusMessage"`
	UnresolvedFindings    *int       `json:"unresolvedFindings"`
	ResourceCount         int        `json:"resourceCount"`
}

func toDataSourceView(ds *models.DataSource) dataSourceView {
	v := dataSourceView{ID: ds.ID, ExternalID: ds.ExternalID, Name: ds.Name, Description: ds.Description, Type: ds.Type,
		Config: models.ResponseConfig(ds.Type, ds.Config), ConnectionID: ds.ConnectionID, IsAutoScanEnabled: ds.IsAutoScanEnabled,
		ProjectID: ds.ProjectID, CreatedAt: ds.CreatedAt, UpdatedAt: ds.UpdatedAt, IsDisconnected: ds.IsDisconnected,
		IsHistoricalScanEnabled: ds.IsHistoricalScanEnabled, IsScanNewCommitsEnabled: ds.IsScanNewCommitsEnabled,
		IsDiscoveryEnabled: ds.IsDiscoveryEnabled}
	if ds.Connection != nil {
		v.Connection = &connectionView{App: ds.Connection.App, Name: ds.Connection.Name, ID: ds.Connection.ID}
	}
	return v
}

type optionsRes struct {
	DataSourceOptions []optionView `json:"dataSourceOptions"`
}

type listReq struct {
	ProjectID *string `query:"projectId" doc:"The ID of the project to list Data Sources from."`
}

type listRes struct {
	DataSources []dataSourceView `json:"dataSources"`
}

type dashboardReq struct {
	ProjectID string `query:"projectId" validate:"required"`
}

type dashboardRes struct {
	DataSources []dashboardView `json:"dataSources"`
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

func (h *Handler) recordList(ctx context.Context, actor *auth.Identity, projectID string, ids []uuid.UUID) {
	h.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: auditlog.Event{
		Type: auditlog.EventTypeSecretScanningDataSourceList, Metadata: map[string]any{"dataSourceIds": ids, "count": len(ids)},
	}})
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, optionsRes]{
		Method:      http.MethodGet,
		Path:        "/data-sources/options",
		OperationID: "listSecretScanningDataSourceOptions",
		Tags:        []string{"Secret Scanning"},
		Description: "List the available Secret Scanning Data Source Options.",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(context.Context, *route.Empty) (*optionsRes, error) {
			options := h.svc.Options()
			views := make([]optionView, len(options))
			for i, o := range options {
				views[i] = optionView{Name: o.Name, Type: o.Type, Connection: o.Connection}
			}
			return &optionsRes{DataSourceOptions: views}, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method:      http.MethodGet,
		Path:        "/data-sources",
		OperationID: "listSecretScanningDataSources",
		Tags:        []string{"Secret Scanning"},
		Description: "List all the Secret Scanning Data Sources for the specified project.",
		Hidden:      true,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *listReq) error {
			if req.ProjectID != nil && strings.TrimSpace(*req.ProjectID) == "" {
				return errutil.Invalid("Project ID required", "projectId")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, dataSources, err := h.svc.List(ctx, actor, projectRef(ctx, actor, req.ProjectID), "")
			if err != nil {
				return nil, err
			}
			views := make([]dataSourceView, len(dataSources))
			ids := make([]uuid.UUID, len(dataSources))
			for i := range dataSources {
				views[i], ids[i] = toDataSourceView(&dataSources[i]), dataSources[i].ID
			}
			h.recordList(ctx, actor, projectID, ids)
			return &listRes{DataSources: views}, nil
		},
	})

	route.Register(r, route.Route[dashboardReq, dashboardRes]{
		Method:      http.MethodGet,
		Path:        "/data-sources-dashboard",
		OperationID: "listSecretScanningDataSourcesDashboard",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth),
		Validate: func(_ context.Context, req *dashboardReq) error {
			req.ProjectID = strings.TrimSpace(req.ProjectID)
			if req.ProjectID == "" {
				return errutil.Invalid("Project ID required", "projectId")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *dashboardReq) (*dashboardRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			summaries, err := h.svc.ListWithDetails(ctx, actor, req.ProjectID)
			if err != nil {
				return nil, err
			}
			views := make([]dashboardView, len(summaries))
			ids := make([]uuid.UUID, len(summaries))
			for i := range summaries {
				s := &summaries[i]
				views[i] = dashboardView{dataSourceView: toDataSourceView(&s.DataSource), LastScannedAt: s.LastScannedAt,
					LastScanStatus: s.LastScanStatus, LastScanStatusMessage: s.LastScanStatusMessage,
					UnresolvedFindings: s.UnresolvedFindings, ResourceCount: s.ResourceCount}
				ids[i] = s.ID
			}
			h.recordList(ctx, actor, req.ProjectID, ids)
			return &dashboardRes{DataSources: views}, nil
		},
	})
}
