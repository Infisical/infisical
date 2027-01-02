// Package handler declares the app connection routes: the two provider-independent ones, and the
// same eight routes for every provider in the registry, followed by that provider's own lookups.
// Spec: backend/src/domains/platform/app-connections/ce/router/app-connection-endpoints.ts.
package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/domain/platform/appconnection/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type AuditLog interface {
	CreateAuditLog(ctx context.Context, dto *auditlog.CreateAuditLogDTO) error
}

type Handler struct {
	svc       *service.Service
	auditLog  AuditLog
	providers *registry.RouteDeps
}

func New(svc *service.Service, auditLog AuditLog, providers *registry.RouteDeps) *Handler {
	return &Handler{svc: svc, auditLog: auditLog, providers: providers}
}

var (
	tags      = []string{"App Connections"}
	authModes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
)

type optionsReq struct {
	ProjectType *string `query:"projectType"`
}

type optionsRes struct {
	AppConnectionOptions []map[string]any `json:"appConnectionOptions"`
}

type listReq struct {
	ProjectID *string `query:"projectId" doc:"The ID of the project to list App Connections from."`
}

// Register mounts everything under /api/v1/app-connections.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[optionsReq, optionsRes]{
		Method: http.MethodGet, Path: "/options", OperationID: "listAppConnectionOptions", Tags: tags,
		Description: "List the available App Connection Options.", RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *optionsReq) (*optionsRes, error) {
			options, err := h.svc.Options(ctx, models.ProjectType(deref(req.ProjectType)))
			if err != nil {
				return nil, err
			}
			return &optionsRes{AppConnectionOptions: options}, nil
		},
	})
	route.Register(r, route.Route[listReq, connectionsRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listAppConnections", Tags: tags,
		Description: "List all the App Connections for the current organization or project.", RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *listReq) (*connectionsRes, error) {
			return h.list(ctx, "", deref(req.ProjectID))
		},
	})
	for _, definition := range registry.All() {
		r.Route("/"+string(definition.App), func(r *route.Router) {
			h.registerProvider(r, definition)
			if definition.Routes != nil {
				definition.Routes(r, h.providers)
			}
		})
	}
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// operationName is the provider's part of an operationId: "AzureKeyVault" in listAzureKeyVaultAppConnections.
func operationName(app models.Provider) string {
	switch app {
	case models.ProviderOnePass:
		return "OnePassword"
	case models.ProviderGitHub:
		return "GitHub"
	case models.ProviderGitHubRadar:
		return "GitHubRadar"
	case models.ProviderGitHubIac:
		return "GitHubIac"
	case models.ProviderGitLab:
		return "GitLab"
	case models.ProviderMsSql:
		return "MsSql"
	case models.ProviderMySql:
		return "MySql"
	case models.ProviderOracleDB:
		return "OracleDb"
	case models.ProviderMongoDB:
		return "MongoDb"
	case models.ProviderTravisCI:
		return "TravisCI"
	case models.ProviderServiceNow:
		return "ServiceNow"
	case models.ProviderClickHouse:
		return "ClickHouse"
	}
	var name strings.Builder
	for _, word := range strings.Split(string(app), "-") {
		if word != "" {
			name.WriteString(strings.ToUpper(word[:1]) + word[1:])
		}
	}
	return name.String()
}

func article(name string) string {
	if name != "" && strings.ContainsRune("aeiouAEIOU", rune(name[0])) {
		return "an"
	}
	return "a"
}

type byIDReq struct {
	ConnectionID uuid.UUID `path:"connectionId"`
}

type byNameReq struct {
	ConnectionName string  `path:"connectionName"`
	ProjectID      *string `query:"projectId"`
}

type createReq struct {
	Body writeBody
}

type updateReq struct {
	ConnectionID uuid.UUID `path:"connectionId"`
	Body         writeBody
}

func (h *Handler) registerProvider(r *route.Router, definition *registry.Definition) {
	app, appName, op := definition.App, definition.App.Name(), operationName(definition.App)

	route.Register(r, route.Route[listReq, connectionsRes]{
		Method: http.MethodGet, Path: "/", OperationID: "list" + op + "AppConnections", Tags: tags,
		Description: "List the " + appName + " Connections for the current organization or project.", RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *listReq) (*connectionsRes, error) {
			return h.list(ctx, app, deref(req.ProjectID))
		},
	})

	route.Register(r, route.Route[listReq, availableRes]{
		Method: http.MethodGet, Path: "/available", OperationID: "list" + op + "AvailableAppConnections", Tags: tags,
		Description: "List the " + appName + " Connections the current user has permission to establish connections within this project.",
		RateLimit:   route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *listReq) (*availableRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID := deref(req.ProjectID)
			available, err := h.svc.ListAvailable(ctx, actor, app, projectID)
			if err != nil {
				return nil, err
			}
			res := &availableRes{AppConnections: make([]availableJSON, len(available))}
			ids := make([]string, len(available))
			for i, c := range available {
				item := availableJSON{App: c.App, Name: c.Name, ID: c.ID, OrgID: c.OrgID, GatewayID: c.GatewayID, GatewayPoolID: c.GatewayPoolID}
				if c.ProjectID != "" {
					projectID := c.ProjectID
					item.ProjectID = &projectID
				}
				res.AppConnections[i], ids[i] = item, c.ID.String()
			}
			appID := string(app)
			err = h.record(ctx, actor, projectID, auditlog.EventTypeGetAvailableAppConnectionsDetails,
				auditlog.GetAvailableAppConnectionsDetailsEventMetadata{App: &appID, Count: len(ids), ConnectionIDs: ids})
			return res, err
		},
	})

	route.Register(r, route.Route[byIDReq, connectionRes]{
		Method: http.MethodGet, Path: "/{connectionId}", OperationID: "get" + op + "AppConnection", Tags: tags,
		Description: "Get the specified " + appName + " Connection by ID.", RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *byIDReq) (*connectionRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			connection, err := h.svc.FindByID(ctx, actor, app, req.ConnectionID, "")
			if err != nil {
				return nil, err
			}
			return h.respond(ctx, actor, connection, auditlog.EventTypeGetAppConnection,
				auditlog.GetAppConnectionEventMetadata{ConnectionID: req.ConnectionID.String()})
		},
	})

	route.Register(r, route.Route[byNameReq, connectionRes]{
		Method: http.MethodGet, Path: "/connection-name/{connectionName}", OperationID: "get" + op + "AppConnectionByName", Tags: tags,
		Description: "Get the specified " + appName + " Connection by name.", RateLimit: route.ReadLimit, Auth: authModes,
		Validate: func(_ context.Context, req *byNameReq) error {
			req.ConnectionName = strings.TrimSpace(req.ConnectionName)
			if req.ConnectionName == "" {
				return &errutil.ValidationError{Issues: []errutil.Issue{{Code: "too_small", Message: "Connection name required", Path: []any{"connectionName"}}}}
			}
			return nil
		},
		Handler: func(ctx context.Context, req *byNameReq) (*connectionRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			connection, err := h.svc.FindByName(ctx, actor, app, req.ConnectionName, strings.TrimSpace(deref(req.ProjectID)))
			if err != nil {
				return nil, err
			}
			return h.respond(ctx, actor, connection, auditlog.EventTypeGetAppConnection,
				auditlog.GetAppConnectionEventMetadata{ConnectionID: connection.ID.String()})
		},
	})

	route.Register(r, route.Route[createReq, connectionRes]{
		Method: http.MethodPost, Path: "/", OperationID: "create" + op + "AppConnection", Tags: tags,
		Description: "Create " + article(appName) + " " + appName + " Connection.", RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *createReq) (*connectionRes, error) {
			if err := definition.WriteError(); err != nil {
				return nil, err
			}
			in, err := parseCreate(&req.Body, definition)
			if err != nil {
				return nil, err
			}
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			connection, err := h.svc.Create(ctx, actor, &service.CreateInput{
				Name: *in.name, Description: in.description, App: app, Method: in.method, Credentials: in.credentials,
				Configuration: in.configuration, IsPlatformManagedCredentials: in.isPlatformManaged != nil && *in.isPlatformManaged,
				GatewayID: in.route.Gateway.ID, GatewayPoolID: in.route.GatewayPool.ID, ProjectID: in.projectID,
				IsAutoRotationEnabled: in.isAutoRotationEnabled != nil && *in.isAutoRotationEnabled, Rotation: in.rotation,
			})
			if err != nil {
				return nil, err
			}
			err = h.record(ctx, actor, in.projectID, auditlog.EventTypeCreateAppConnection, auditlog.CreateAppConnectionEventMetadata{
				Name: *in.name, Method: in.method, App: string(app), ConnectionID: connection.ID.String(),
				IsPlatformManagedCredentials: in.isPlatformManaged,
			})
			if err != nil {
				return nil, err
			}
			h.svc.RecordChange(ctx, actor, telemetrymodels.EventAppConnectionCreated, connection)
			return &connectionRes{AppConnection: toConnectionJSON(connection)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, connectionRes]{
		Method: http.MethodPatch, Path: "/{connectionId}", OperationID: "update" + op + "AppConnection", Tags: tags,
		Description: "Update the specified " + appName + " Connection.", RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *updateReq) (*connectionRes, error) {
			if err := definition.WriteError(); err != nil {
				return nil, err
			}
			in, err := parseUpdate(&req.Body, definition)
			if err != nil {
				return nil, err
			}
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			connection, err := h.svc.Update(ctx, actor, app, &service.UpdateInput{
				ConnectionID: req.ConnectionID, Name: in.name, SetDescription: in.setDescription, Description: in.description,
				Credentials: in.credentials, SetConfiguration: in.setConfiguration, Configuration: in.configuration,
				IsPlatformManagedCredentials: in.isPlatformManaged, Route: in.route,
				IsAutoRotationEnabled: in.isAutoRotationEnabled, Rotation: in.rotation,
			}, "")
			if err != nil {
				return nil, err
			}
			res, err := h.respond(ctx, actor, connection, auditlog.EventTypeUpdateAppConnection, auditlog.UpdateAppConnectionEventMetadata{
				Name: in.name, Description: in.description, CredentialsUpdated: in.credentials != nil,
				ConnectionID: req.ConnectionID.String(), IsPlatformManagedCredentials: in.isPlatformManaged,
			})
			if err == nil {
				h.svc.RecordChange(ctx, actor, telemetrymodels.EventAppConnectionUpdated, connection)
			}
			return res, err
		},
	})

	route.Register(r, route.Route[byIDReq, connectionRes]{
		Method: http.MethodDelete, Path: "/{connectionId}", OperationID: "delete" + op + "AppConnection", Tags: tags,
		Description: "Delete the specified " + appName + " Connection.", RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *byIDReq) (*connectionRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			connection, err := h.svc.Delete(ctx, actor, app, req.ConnectionID, "")
			if err != nil {
				return nil, err
			}
			res, err := h.respond(ctx, actor, connection, auditlog.EventTypeDeleteAppConnection,
				auditlog.DeleteAppConnectionEventMetadata{ConnectionID: req.ConnectionID.String()})
			if err == nil {
				h.svc.RecordChange(ctx, actor, telemetrymodels.EventAppConnectionDeleted, connection)
			}
			return res, err
		},
	})

	route.Register(r, route.Route[byIDReq, connectionRes]{
		Method: http.MethodPost, Path: "/{connectionId}/rotate-credentials", OperationID: "rotate" + op + "AppConnectionCredentials", Tags: tags,
		Description: "Rotate the credentials for the specified " + appName + " Connection.", RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *byIDReq) (*connectionRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			connection, err := h.svc.RotateCredentials(ctx, actor, app, req.ConnectionID, "")
			if err != nil {
				return nil, err
			}
			return h.respond(ctx, actor, connection, auditlog.EventTypeRotateAppConnectionCredentials,
				auditlog.RotateAppConnectionCredentialsEventMetadata{ConnectionID: req.ConnectionID.String()})
		},
	})
}

func (h *Handler) list(ctx context.Context, app models.Provider, projectID string) (*connectionsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	connections, err := h.svc.List(ctx, actor, app, projectID)
	if err != nil {
		return nil, err
	}
	listed, ids := toConnectionsJSON(connections)
	metadata := auditlog.GetAppConnectionsEventMetadata{Count: len(ids), ConnectionIDs: ids}
	if app != "" {
		appID := string(app)
		metadata.App = &appID
	}
	if err := h.record(ctx, actor, projectID, auditlog.EventTypeGetAppConnections, metadata); err != nil {
		return nil, err
	}
	return &connectionsRes{AppConnections: listed}, nil
}

// respond records the event against the connection's project and returns the connection.
func (h *Handler) respond(ctx context.Context, actor *auth.Identity, connection *models.Revealed, eventType auditlog.EventType, metadata any) (*connectionRes, error) {
	if err := h.record(ctx, actor, connection.ProjectID, eventType, metadata); err != nil {
		return nil, err
	}
	return &connectionRes{AppConnection: toConnectionJSON(connection)}, nil
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, projectID string, eventType auditlog.EventType, metadata any) error {
	return recordAppConnectionAudit(ctx, h.auditLog, actor, projectID, eventType, metadata)
}

func recordAppConnectionAudit(ctx context.Context, audit AuditLog, actor *auth.Identity, projectID string, eventType auditlog.EventType, metadata any) error {
	auditActor, err := auditlog.ActorFromIdentity(actor)
	if err != nil {
		return errutil.InternalServer("Failed to create audit log").WithErrf("appconnection.record(event=%s): %w", eventType, err)
	}
	orgID := actor.OrgID
	dto := &auditlog.CreateAuditLogDTO{
		Event: auditlog.Event{Type: eventType, Metadata: metadata}, Actor: auditActor, OrgID: &orgID,
		IPAddress: actor.IPAddress, UserAgent: actor.UserAgent, UserAgentType: actor.UserAgentType,
	}
	if projectID != "" {
		dto.ProjectID = &projectID
	}
	if err := audit.CreateAuditLog(ctx, dto); err != nil {
		return errutil.InternalServer("Failed to create audit log").WithErrf("appconnection.record(event=%s): %w", eventType, err)
	}
	return nil
}
