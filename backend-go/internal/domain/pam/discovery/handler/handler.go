// Package handler exposes PAM discovery over HTTP.
// Spec: backend/src/ee/routes/v1/pam-routers/pam-discovery-router.ts.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/discovery/models"
	"github.com/infisical/api/internal/domain/pam/discovery/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/projectid"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AuditEvent is a discovery audit log entry.
type AuditEvent struct {
	ProjectID     string
	SourceID      uuid.UUID
	DiscoveryType models.Type
	Name          string
}

type AuditLog interface {
	RecordSourceCreated(ctx context.Context, actor *auth.Identity, event AuditEvent) error
	RecordSourceUpdated(ctx context.Context, actor *auth.Identity, event AuditEvent) error
	RecordSourceDeleted(ctx context.Context, actor *auth.Identity, event AuditEvent) error
	RecordScanTriggered(ctx context.Context, actor *auth.Identity, event AuditEvent) error
}

type Handler struct {
	svc        *service.Service
	audit      AuditLog
	pamProject func(http.Handler) http.Handler
}

// New builds the handler. pamProject resolves the organization's PAM project into the request context.
func New(svc *service.Service, audit AuditLog, pamProject func(http.Handler) http.Handler) *Handler {
	return &Handler{svc: svc, audit: audit, pamProject: pamProject}
}

var tags = []string{"PAM Discovery"}

var (
	readAuth  = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	writeAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
)

// Source is the wire shape (PamDiscoverySourcesSchema with the last run).
type Source struct {
	ID                     uuid.UUID       `json:"id"`
	ProjectID              string          `json:"projectId"`
	Name                   string          `json:"name"`
	DiscoveryType          string          `json:"discoveryType"`
	GatewayID              *uuid.UUID      `json:"gatewayId"`
	GatewayPoolID          *uuid.UUID      `json:"gatewayPoolId"`
	CredentialAccountID    uuid.UUID       `json:"credentialAccountId"`
	DiscoveryConfiguration json.RawMessage `json:"discoveryConfiguration"`
	Schedule               string          `json:"schedule"`
	LastRunAt              *time.Time      `json:"lastRunAt"`
	CreatedAt              time.Time       `json:"createdAt"`
	UpdatedAt              time.Time       `json:"updatedAt"`
}

// SourceWithRun adds the outcome of the source's most recent run, null when it never ran.
type SourceWithRun struct {
	Source
	LastRunStatus *string `json:"lastRunStatus"`
	LastRunError  *string `json:"lastRunError"`
}

func toSource(src *models.Source) Source {
	r := src.Record()
	return Source{
		ID: r.ID, ProjectID: r.ProjectID, Name: r.Name, DiscoveryType: string(r.DiscoveryType), GatewayID: r.GatewayID,
		GatewayPoolID: r.GatewayPoolID, CredentialAccountID: r.CredentialAccountID,
		DiscoveryConfiguration: r.DiscoveryConfiguration, Schedule: string(r.Schedule), LastRunAt: r.LastRunAt,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
}

func toSourceWithRun(s service.SourceStatus) SourceWithRun {
	out := SourceWithRun{Source: toSource(s.Source), LastRunError: s.LastRunError}
	if s.LastRunStatus != nil {
		status := string(*s.LastRunStatus)
		out.LastRunStatus = &status
	}
	return out
}

// Run is the wire shape (PamDiscoverySourceRunsSchema).
type Run struct {
	ID                     uuid.UUID       `json:"id"`
	DiscoverySourceID      uuid.UUID       `json:"discoverySourceId"`
	Status                 string          `json:"status"`
	TriggeredBy            string          `json:"triggeredBy"`
	DiscoveredCount        int             `json:"discoveredCount"`
	NewCount               int             `json:"newCount"`
	ErrorMessage           *string         `json:"errorMessage"`
	MachineErrors          json.RawMessage `json:"machineErrors"`
	StartedAt              *time.Time      `json:"startedAt"`
	CompletedAt            *time.Time      `json:"completedAt"`
	CreatedAt              time.Time       `json:"createdAt"`
	UpdatedAt              time.Time       `json:"updatedAt"`
	DependencyCount        *int            `json:"dependencyCount"`
	NewDependencyCount     *int            `json:"newDependencyCount"`
	SkippedAccountCount    *int            `json:"skippedAccountCount"`
	SkippedDependencyCount *int            `json:"skippedDependencyCount"`
}

func toRun(r models.Run) Run {
	machineErrors := r.MachineErrors
	if len(machineErrors) == 0 {
		machineErrors = json.RawMessage("null")
	}
	return Run{
		ID: r.ID, DiscoverySourceID: r.DiscoverySourceID, Status: string(r.Status), TriggeredBy: string(r.TriggeredBy),
		DiscoveredCount: r.DiscoveredCount, NewCount: r.NewCount, ErrorMessage: r.ErrorMessage, MachineErrors: machineErrors,
		StartedAt: r.StartedAt, CompletedAt: r.CompletedAt, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		DependencyCount: r.DependencyCount, NewDependencyCount: r.NewDependencyCount,
		SkippedAccountCount: r.SkippedAccountCount, SkippedDependencyCount: r.SkippedDependencyCount,
	}
}

type (
	TypeMetadata struct {
		Type                  string `json:"type"`
		Name                  string `json:"name"`
		Icon                  string `json:"icon"`
		CredentialAccountType string `json:"credentialAccountType"`
	}
	typesRes struct {
		DiscoveryTypes []TypeMetadata `json:"discoveryTypes"`
	}

	listReq struct {
		Search *string `query:"search"`
	}
	listRes struct {
		Sources []SourceWithRun `json:"sources"`
	}

	sourceReq struct {
		SourceID uuid.UUID `path:"sourceId"`
	}
	sourceRes struct {
		Source Source `json:"source"`
	}
	sourceWithRunRes struct {
		Source SourceWithRun `json:"source"`
	}
	messageRes struct {
		Message string `json:"message"`
	}

	createReq struct {
		Body struct {
			Name                string          `json:"name" validate:"required"`
			CredentialAccountID uuid.UUID       `json:"credentialAccountId" validate:"required" doc:"The PAM account used to authenticate and scan"`
			GatewayID           *uuid.UUID      `json:"gatewayId"`
			GatewayPoolID       *uuid.UUID      `json:"gatewayPoolId"`
			Schedule            *string         `json:"schedule" enum:"manual,daily,weekly"`
			Configuration       json.RawMessage `json:"configuration"`
		}
	}
	updateReq struct {
		SourceID uuid.UUID `path:"sourceId"`
		Body     struct {
			Name                *string         `json:"name"`
			CredentialAccountID *uuid.UUID      `json:"credentialAccountId"`
			GatewayID           json.RawMessage `json:"gatewayId" doc:"A gateway ID, or null to detach the gateway"`
			GatewayPoolID       json.RawMessage `json:"gatewayPoolId" doc:"A gateway pool ID, or null to detach the pool"`
			Schedule            *string         `json:"schedule" enum:"manual,daily,weekly"`
			Configuration       json.RawMessage `json:"configuration"`
		}
	}

	runsReq struct {
		SourceID uuid.UUID `path:"sourceId"`
		Offset   int       `query:"offset" default:"0" validate:"min=0"`
		Limit    int       `query:"limit" default:"20" validate:"min=1,max=100"`
	}
	runsRes struct {
		Runs []Run `json:"runs"`
	}

	accountsReq struct {
		SourceID uuid.UUID `path:"sourceId"`
		Search   *string   `query:"search"`
		Offset   int       `query:"offset" default:"0" validate:"min=0"`
		Limit    int       `query:"limit" default:"20" validate:"min=1,max=100"`
	}
	Dependency struct {
		ID      uuid.UUID `json:"id"`
		Type    string    `json:"type"`
		Name    string    `json:"name"`
		Machine string    `json:"machine"`
	}
	DiscoveredAccount struct {
		ID              uuid.UUID    `json:"id"`
		AccountType     string       `json:"accountType"`
		Name            string       `json:"name"`
		Fingerprint     string       `json:"fingerprint"`
		CreatedAt       time.Time    `json:"createdAt"`
		DependencyCount int          `json:"dependencyCount"`
		Dependencies    []Dependency `json:"dependencies"`
	}
	discoveredRes struct {
		DiscoveredAccounts []DiscoveredAccount `json:"discoveredAccounts"`
		TotalCount         int                 `json:"totalCount"`
	}
	StaleAccount struct {
		ID               uuid.UUID  `json:"id"`
		AccountID        uuid.UUID  `json:"accountId"`
		Name             string     `json:"name"`
		FolderID         *uuid.UUID `json:"folderId"`
		FolderName       *string    `json:"folderName"`
		AccountType      string     `json:"accountType"`
		LastDiscoveredAt *time.Time `json:"lastDiscoveredAt"`
	}
	staleRes struct {
		Accounts   []StaleAccount `json:"accounts"`
		TotalCount int            `json:"totalCount"`
	}

	importReq struct {
		SourceID uuid.UUID `path:"sourceId"`
		Body     struct {
			FolderID uuid.UUID `json:"folderId" validate:"required"`
			Accounts []struct {
				DiscoveredAccountID uuid.UUID  `json:"discoveredAccountId" validate:"required"`
				TemplateID          uuid.UUID  `json:"templateId" validate:"required"`
				Name                *string    `json:"name"`
				RotationAccountID   *uuid.UUID `json:"rotationAccountId"`
			} `json:"accounts" validate:"required,min=1,max=1000,dive"`
		}
	}
	ImportResult struct {
		DiscoveredAccountID string  `json:"discoveredAccountId"`
		Status              string  `json:"status"`
		AccountID           *string `json:"accountId,omitempty"`
		Name                *string `json:"name,omitempty"`
		Message             *string `json:"message,omitempty"`
		RotationAccountID   *string `json:"rotationAccountId,omitempty"`
		RotationStatus      *string `json:"rotationStatus,omitempty"`
		RotationMessage     *string `json:"rotationMessage,omitempty"`
	}
	importRes struct {
		Results []ImportResult `json:"results"`
	}
)

func pageOf(search *string, offset, limit int) models.Page {
	page := models.Page{Offset: offset, Limit: limit}
	if search != nil {
		page.Search = *search
	}
	return page
}

// pamRequest returns the actor and the organization's PAM project.
func pamRequest(ctx context.Context) (*auth.Identity, string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, "", err
	}
	projectID := projectid.PAM(ctx)
	if projectID == "" {
		return nil, "", errutil.BadRequest("Missing PAM project")
	}
	return actor, projectID, nil
}

func pascal(t models.Type) string {
	parts := strings.Split(string(t), "-")
	for i, p := range parts {
		if p != "" {
			parts[i] = strings.ToUpper(p[:1]) + p[1:]
		}
	}
	return strings.Join(parts, "")
}

// Register mounts the routes under /api/v1/pam/discovery-sources.
func (h *Handler) Register(r *route.Router) {
	middleware := []func(http.Handler) http.Handler{h.pamProject}
	for _, info := range models.Types() {
		h.registerType(r, info.Type, middleware)
	}

	route.Register(r, route.Route[route.Empty, typesRes]{
		Method: http.MethodGet, Path: "/types", OperationID: "listPamDiscoveryTypes", Tags: tags, Hidden: true,
		Description: "List supported PAM discovery source types",
		Auth:        readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(context.Context, *route.Empty) (*typesRes, error) {
			out := typesRes{DiscoveryTypes: []TypeMetadata{}}
			for _, info := range models.Types() {
				out.DiscoveryTypes = append(out.DiscoveryTypes, TypeMetadata{
					Type: string(info.Type), Name: info.Name, Icon: info.Icon, CredentialAccountType: info.CredentialAccountType,
				})
			}
			return &out, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listPamDiscoverySources", Tags: tags, Hidden: true,
		Description: "List PAM discovery sources",
		Auth:        readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, projectID, err := pamRequest(ctx)
			if err != nil {
				return nil, err
			}
			search := ""
			if req.Search != nil {
				search = *req.Search
			}
			sources, err := h.svc.List(ctx, actor, projectID, search)
			if err != nil {
				return nil, err
			}
			out := listRes{Sources: make([]SourceWithRun, 0, len(sources))}
			for _, s := range sources {
				out.Sources = append(out.Sources, toSourceWithRun(s))
			}
			return &out, nil
		},
	})

	route.Register(r, route.Route[runsReq, runsRes]{
		Method: http.MethodGet, Path: "/{sourceId}/runs", OperationID: "listPamDiscoveryRuns", Tags: tags, Hidden: true,
		Description: "List scan runs for a PAM discovery source",
		Auth:        readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *runsReq) (*runsRes, error) {
			actor, projectID, err := pamRequest(ctx)
			if err != nil {
				return nil, err
			}
			runs, err := h.svc.ListRuns(ctx, actor, projectID, req.SourceID, req.Offset, req.Limit)
			if err != nil {
				return nil, err
			}
			out := runsRes{Runs: make([]Run, 0, len(runs))}
			for _, run := range runs {
				out.Runs = append(out.Runs, toRun(run))
			}
			return &out, nil
		},
	})

	route.Register(r, route.Route[accountsReq, discoveredRes]{
		Method: http.MethodGet, Path: "/{sourceId}/discovered-accounts", OperationID: "listPamDiscoveredAccounts", Tags: tags,
		Hidden: true, Description: "List staged accounts discovered by a PAM discovery source",
		Auth: readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *accountsReq) (*discoveredRes, error) {
			actor, projectID, err := pamRequest(ctx)
			if err != nil {
				return nil, err
			}
			accounts, total, err := h.svc.ListDiscovered(ctx, actor, projectID, req.SourceID, pageOf(req.Search, req.Offset, req.Limit))
			if err != nil {
				return nil, err
			}
			out := discoveredRes{DiscoveredAccounts: make([]DiscoveredAccount, 0, len(accounts)), TotalCount: total}
			for _, a := range accounts {
				deps := make([]Dependency, 0, len(a.Dependencies))
				for _, d := range a.Dependencies {
					deps = append(deps, Dependency{ID: d.ID, Type: d.Type, Name: d.Name, Machine: d.Machine})
				}
				out.DiscoveredAccounts = append(out.DiscoveredAccounts, DiscoveredAccount{
					ID: a.ID, AccountType: a.AccountType, Name: a.Name, Fingerprint: a.Fingerprint, CreatedAt: a.CreatedAt,
					DependencyCount: len(deps), Dependencies: deps,
				})
			}
			return &out, nil
		},
	})

	route.Register(r, route.Route[accountsReq, staleRes]{
		Method: http.MethodGet, Path: "/{sourceId}/stale-accounts", OperationID: "listPamStaleAccounts", Tags: tags, Hidden: true,
		Description: "List imported accounts the discovery source's latest scan no longer found in the environment",
		Auth:        readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *accountsReq) (*staleRes, error) {
			actor, projectID, err := pamRequest(ctx)
			if err != nil {
				return nil, err
			}
			accounts, total, err := h.svc.ListStale(ctx, actor, projectID, req.SourceID, pageOf(req.Search, req.Offset, req.Limit))
			if err != nil {
				return nil, err
			}
			out := staleRes{Accounts: make([]StaleAccount, 0, len(accounts)), TotalCount: total}
			for _, a := range accounts {
				out.Accounts = append(out.Accounts, StaleAccount{
					ID: a.ID, AccountID: a.AccountID, Name: a.AccountName, FolderID: a.FolderID, FolderName: a.FolderName,
					AccountType: a.AccountType, LastDiscoveredAt: a.LastDiscoveredAt,
				})
			}
			return &out, nil
		},
	})

	route.Register(r, route.Route[importReq, importRes]{
		Method: http.MethodPost, Path: "/{sourceId}/discovered-accounts/import", OperationID: "importPamDiscoveredAccounts",
		Tags: tags, Hidden: true, Description: "Import staged accounts into a folder",
		Auth: readAuth, RateLimit: route.WriteLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *importReq) (*importRes, error) {
			actor, projectID, err := pamRequest(ctx)
			if err != nil {
				return nil, err
			}
			return nil, h.svc.Import(ctx, actor, projectID, req.SourceID)
		},
	})
}

func (h *Handler) registerType(r *route.Router, t models.Type, middleware []func(http.Handler) http.Handler) {
	prefix, name := "/"+string(t), pascal(t)

	route.Register(r, route.Route[createReq, sourceRes]{
		Method: http.MethodPost, Path: prefix, OperationID: "create" + name + "PamDiscoverySource", Tags: tags, Hidden: true,
		Description: "Create a new " + string(t) + " PAM discovery source",
		Auth:        readAuth, RateLimit: route.WriteLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *createReq) (*sourceRes, error) {
			name, err := validateCreate(t, req)
			if err != nil {
				return nil, err
			}
			actor, projectID, err := pamRequest(ctx)
			if err != nil {
				return nil, err
			}
			schedule := models.ScheduleManual
			if req.Body.Schedule != nil {
				schedule = models.Schedule(*req.Body.Schedule)
			}
			created, err := h.svc.Create(ctx, actor, projectID, &service.CreateInput{
				DiscoveryType: t, Name: name, CredentialAccountID: req.Body.CredentialAccountID, GatewayID: req.Body.GatewayID,
				GatewayPoolID: req.Body.GatewayPoolID, Schedule: schedule, Configuration: req.Body.Configuration,
			})
			if err != nil {
				return nil, err
			}
			event := AuditEvent{ProjectID: projectID, SourceID: created.ID(), DiscoveryType: t, Name: name}
			if err := h.audit.RecordSourceCreated(ctx, actor, event); err != nil {
				return nil, err
			}
			return &sourceRes{Source: toSource(created)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, sourceRes]{
		Method: http.MethodPatch, Path: prefix + "/{sourceId}", OperationID: "update" + name + "PamDiscoverySource", Tags: tags,
		Hidden: true, Description: "Update a " + string(t) + " PAM discovery source",
		Auth: readAuth, RateLimit: route.WriteLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *updateReq) (*sourceRes, error) {
			in, err := validateUpdate(t, req)
			if err != nil {
				return nil, err
			}
			actor, projectID, err := pamRequest(ctx)
			if err != nil {
				return nil, err
			}
			updated, err := h.svc.Update(ctx, actor, projectID, t, req.SourceID, in)
			if err != nil {
				return nil, err
			}
			event := AuditEvent{ProjectID: projectID, SourceID: updated.ID(), DiscoveryType: t}
			if err := h.audit.RecordSourceUpdated(ctx, actor, event); err != nil {
				return nil, err
			}
			return &sourceRes{Source: toSource(updated)}, nil
		},
	})

	route.Register(r, route.Route[sourceReq, sourceWithRunRes]{
		Method: http.MethodGet, Path: prefix + "/{sourceId}", OperationID: "get" + name + "PamDiscoverySource", Tags: tags,
		Hidden: true, Description: "Get a " + string(t) + " PAM discovery source",
		Auth: readAuth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *sourceReq) (*sourceWithRunRes, error) {
			actor, projectID, err := pamRequest(ctx)
			if err != nil {
				return nil, err
			}
			src, err := h.svc.Get(ctx, actor, projectID, t, req.SourceID)
			if err != nil {
				return nil, err
			}
			return &sourceWithRunRes{Source: toSourceWithRun(*src)}, nil
		},
	})

	route.Register(r, route.Route[sourceReq, sourceRes]{
		Method: http.MethodDelete, Path: prefix + "/{sourceId}", OperationID: "delete" + name + "PamDiscoverySource", Tags: tags,
		Hidden: true, Description: "Delete a " + string(t) + " PAM discovery source",
		Auth: writeAuth, RateLimit: route.WriteLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *sourceReq) (*sourceRes, error) {
			actor, projectID, err := pamRequest(ctx)
			if err != nil {
				return nil, err
			}
			deleted, err := h.svc.Delete(ctx, actor, projectID, t, req.SourceID)
			if err != nil {
				return nil, err
			}
			if err := h.audit.RecordSourceDeleted(ctx, actor, AuditEvent{ProjectID: projectID, SourceID: deleted.ID(), DiscoveryType: t}); err != nil {
				return nil, err
			}
			return &sourceRes{Source: toSource(deleted)}, nil
		},
	})

	route.Register(r, route.Route[sourceReq, messageRes]{
		Method: http.MethodPost, Path: prefix + "/{sourceId}/scan", OperationID: "scan" + name + "PamDiscoverySource", Tags: tags,
		Hidden: true, Description: "Trigger a scan for a " + string(t) + " PAM discovery source",
		Auth: writeAuth, RateLimit: route.WriteLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *sourceReq) (*messageRes, error) {
			actor, projectID, err := pamRequest(ctx)
			if err != nil {
				return nil, err
			}
			if err := h.svc.TriggerScan(ctx, actor, projectID, t, req.SourceID); err != nil {
				return nil, err
			}
			if err := h.audit.RecordScanTriggered(ctx, actor, AuditEvent{ProjectID: projectID, SourceID: req.SourceID, DiscoveryType: t}); err != nil {
				return nil, err
			}
			return &messageRes{Message: "Scan started"}, nil
		},
	})
}
