package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/domain/platform/appconnproviders/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type CRUDRecorder interface {
	Record(context.Context, *auth.Identity, *audit.RecordInput)
}

func (h *Handler) SetCRUD(crud *service.CRUD, recorder CRUDRecorder) {
	h.crud, h.audit = crud, recorder
}

type projectQuery struct {
	ProjectID string `query:"projectId"`
}
type connectionByNameReq struct {
	ConnectionName string `path:"connectionName"`
	ProjectID      string `query:"projectId"`
}

type connectionSummary struct {
	ID            uuid.UUID  `json:"id"`
	App           models.App `json:"app"`
	Name          string     `json:"name"`
	OrgID         uuid.UUID  `json:"orgId"`
	ProjectID     *string    `json:"projectId"`
	GatewayID     *uuid.UUID `json:"gatewayId"`
	GatewayPoolID *uuid.UUID `json:"gatewayPoolId"`
}

type connectionWire struct {
	connectionSummary
	Method          string                     `json:"method"`
	Description     *string                    `json:"description"`
	Version         int                        `json:"version"`
	CreatedAt       string                     `json:"createdAt"`
	UpdatedAt       string                     `json:"updatedAt"`
	PlatformManaged *bool                      `json:"isPlatformManagedCredentials"`
	AutoRotation    bool                       `json:"isAutoRotationEnabled"`
	Credentials     map[string]json.RawMessage `json:"credentials"`
	CredentialsHash string                     `json:"credentialsHash"`
	Project         *projectWire               `json:"project,omitempty"`
}

type projectWire struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Type string `json:"type"`
	Slug string `json:"slug"`
}

type connectionsRes struct {
	Connections []connectionWire `json:"appConnections"`
}
type availableRes struct {
	Connections []connectionSummary `json:"appConnections"`
}
type connectionRes struct {
	Connection connectionWire `json:"appConnection"`
}

type mutationBody struct {
	Name            *string                    `json:"name,omitempty"`
	Description     json.RawMessage            `json:"description,omitempty"`
	Credentials     map[string]json.RawMessage `json:"credentials,omitempty"`
	GatewayID       json.RawMessage            `json:"gatewayId,omitempty"`
	GatewayPoolID   json.RawMessage            `json:"gatewayPoolId,omitempty"`
	PlatformManaged *bool                      `json:"isPlatformManagedCredentials,omitempty"`
	AutoRotation    *bool                      `json:"isAutoRotationEnabled,omitempty"`
	Rotation        json.RawMessage            `json:"rotation,omitempty"`
	Configuration   json.RawMessage            `json:"configuration,omitempty"`
}
type createConnectionReq struct {
	Body struct {
		mutationBody
		Method    string `json:"method" validate:"required"`
		ProjectID string `json:"projectId,omitempty" validate:"omitempty,max=36"`
	}
}
type updateConnectionReq struct {
	ConnectionID string `path:"connectionId" validate:"uuid"`
	Body         mutationBody
}

// parse reads the fields create and update share. advanced reports a field whose support (gateways,
// rotation, configuration, platform-managed updates) is not ported; create handles
// isPlatformManagedCredentials itself.
func (b *mutationBody) parse() (*string, **string, bool, error) {
	var desc **string
	if b.Description != nil {
		var value *string
		if err := json.Unmarshal(b.Description, &value); err != nil {
			return nil, nil, false, errutil.Invalid("Expected string", "description")
		}
		if value != nil {
			trimmed := strings.TrimSpace(*value)
			if len([]rune(trimmed)) > 255 {
				return nil, nil, false, errutil.Invalid("String must contain at most 255 character(s)", "description")
			}
			value = &trimmed
		}
		desc = &value
	}
	var name *string
	if b.Name != nil {
		clean := strings.TrimSpace(*b.Name)
		if clean == "" || len([]rune(clean)) > 64 {
			return nil, nil, false, errutil.Invalid("Invalid connection name", "name")
		}
		name = &clean
	}
	advanced := (b.PlatformManaged != nil && *b.PlatformManaged) || b.hasUnportedCreateFields()
	return name, desc, advanced, nil
}

func (b *mutationBody) hasUnportedCreateFields() bool {
	present := func(v json.RawMessage) bool { return v != nil && !bytes.Equal(v, []byte("null")) }
	return (b.AutoRotation != nil && *b.AutoRotation) ||
		present(b.GatewayID) || present(b.GatewayPoolID) || present(b.Rotation) || present(b.Configuration)
}

func summarizeConnection(rec models.Record) connectionSummary {
	return connectionSummary{ID: rec.ID, App: rec.App, Name: rec.Name, OrgID: rec.OrgID,
		ProjectID: rec.ProjectID, GatewayID: rec.GatewayID, GatewayPoolID: rec.GatewayPoolID}
}

func presentConnection(view *service.ConnectionView) connectionWire {
	rec := view.Record
	stamp := func(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }
	out := connectionWire{connectionSummary: summarizeConnection(rec), Method: rec.Method, Description: rec.Description, Version: rec.Version,
		CreatedAt: stamp(rec.CreatedAt), UpdatedAt: stamp(rec.UpdatedAt), PlatformManaged: rec.PlatformManaged,
		AutoRotation: rec.AutoRotation, Credentials: view.Credentials, CredentialsHash: view.CredentialsHash}
	if p := rec.Project; p != nil {
		out.Project = &projectWire{ID: p.ID, Name: p.Name, Type: p.Type, Slug: p.Slug}
	}
	return out
}

func (h *Handler) record(ctx context.Context, actor *auth.Identity, project string, event audit.EventType, metadata any) {
	if h.audit != nil {
		h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: project, Event: audit.Event{Type: event, Metadata: metadata}})
	}
}

func (h *Handler) presentRead(ctx context.Context, actor *auth.Identity, view *service.ConnectionView, err error) (*connectionRes, error) {
	if err != nil {
		return nil, err
	}
	var project string
	if view.Record.ProjectID != nil {
		project = *view.Record.ProjectID
	}
	h.record(ctx, actor, project, audit.EventTypeGetAppConnection, audit.GetAppConnectionEventMetadata{ConnectionID: view.Record.ID.String()})
	return &connectionRes{Connection: presentConnection(view)}, nil
}

func (h *Handler) presentMutation(ctx context.Context, actor *auth.Identity, view *service.ConnectionView, event audit.EventType, metadata map[string]any) (*connectionRes, error) {
	var project string
	if view.Record.ProjectID != nil {
		project = *view.Record.ProjectID
	}
	metadata["connectionId"] = view.Record.ID.String()
	h.record(ctx, actor, project, event, metadata)
	return &connectionRes{Connection: presentConnection(view)}, nil
}

func (h *Handler) registerProvider(r *route.Router, provider service.Provider) {
	app, op := provider.App, provider.OperationName()
	lookup(r, "/", "list"+op+"AppConnections", machineAuth(), func(ctx context.Context, actor *auth.Identity, req *projectQuery) (*connectionsRes, error) {
		views, err := h.crud.List(ctx, actor, app, req.ProjectID)
		if err != nil {
			return nil, err
		}
		connections, ids := make([]connectionWire, 0, len(views)), make([]string, 0, len(views))
		for i := range views {
			connections = append(connections, presentConnection(&views[i]))
			ids = append(ids, views[i].Record.ID.String())
		}
		name := string(app)
		h.record(ctx, actor, req.ProjectID, audit.EventTypeGetAppConnections, audit.GetAppConnectionsEventMetadata{App: &name, Count: len(ids), ConnectionIDs: ids})
		return &connectionsRes{Connections: connections}, nil
	})
	lookup(r, "/available", "list"+op+"AvailableAppConnections", machineAuth(), func(ctx context.Context, actor *auth.Identity, req *projectQuery) (*availableRes, error) {
		records, err := h.crud.Available(ctx, actor, app, req.ProjectID)
		if err != nil {
			return nil, err
		}
		connections, ids := make([]connectionSummary, 0, len(records)), make([]string, 0, len(records))
		for i := range records {
			connections = append(connections, summarizeConnection(records[i]))
			ids = append(ids, records[i].ID.String())
		}
		name := string(app)
		h.record(ctx, actor, req.ProjectID, audit.EventTypeGetAvailableAppConnectionsDetails, audit.GetAvailableAppConnectionsDetailsEventMetadata{App: &name, Count: len(ids), ConnectionIDs: ids})
		return &availableRes{Connections: connections}, nil
	})
	lookup(r, "/{connectionId}", "get"+op+"AppConnection", machineAuth(), func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*connectionRes, error) {
		view, err := h.crud.Get(ctx, actor, app, connectionID(req.ConnectionID))
		return h.presentRead(ctx, actor, view, err)
	})
	lookup(r, "/connection-name/{connectionName}", "get"+op+"AppConnectionByName", machineAuth(), func(ctx context.Context, actor *auth.Identity, req *connectionByNameReq) (*connectionRes, error) {
		name := strings.TrimSpace(req.ConnectionName)
		if name == "" {
			return nil, errutil.Invalid("Connection name required", "connectionName")
		}
		view, err := h.crud.GetByName(ctx, actor, app, strings.TrimSpace(req.ProjectID), name)
		return h.presentRead(ctx, actor, view, err)
	})
	mutation(r, http.MethodPost, "/", "create"+op+"AppConnection", func(ctx context.Context, actor *auth.Identity, req *createConnectionReq) (*connectionRes, error) {
		name, desc, advanced, err := req.Body.parse()
		if err != nil {
			return nil, err
		}
		if name == nil {
			return nil, errutil.Invalid("Required", "name")
		}
		if req.Body.Credentials == nil {
			return nil, errutil.Invalid("Required", "credentials")
		}
		platformManaged := req.Body.PlatformManaged != nil && *req.Body.PlatformManaged
		advanced = advanced && (!platformManaged || req.Body.hasUnportedCreateFields())
		input := service.Create{App: app, Name: *name, Method: req.Body.Method, ProjectID: req.Body.ProjectID, Credentials: req.Body.Credentials,
			PlatformManaged: platformManaged, Advanced: advanced}
		if desc != nil {
			input.Description = *desc
		}
		view, err := h.crud.Create(ctx, actor, input)
		if err != nil {
			return nil, err
		}
		metadata := map[string]any{"name": *name, "method": req.Body.Method, "app": app}
		if req.Body.PlatformManaged != nil {
			metadata["isPlatformManagedCredentials"] = *req.Body.PlatformManaged
		}
		return h.presentMutation(ctx, actor, view, audit.EventTypeCreateAppConnection, metadata)
	})
	idPath := "/{connectionId}"
	mutation(r, http.MethodPatch, idPath, "update"+op+"AppConnection", func(ctx context.Context, actor *auth.Identity, req *updateConnectionReq) (*connectionRes, error) {
		name, desc, advanced, err := req.Body.parse()
		if err != nil {
			return nil, err
		}
		view, err := h.crud.Update(ctx, actor, app, connectionID(req.ConnectionID), service.Update{Name: name, Description: desc, Credentials: req.Body.Credentials, Advanced: advanced})
		if err != nil {
			return nil, err
		}
		metadata := map[string]any{"credentialsUpdated": req.Body.Credentials != nil}
		if name != nil {
			metadata["name"] = *name
		}
		if desc != nil {
			metadata["description"] = *desc
		}
		if req.Body.PlatformManaged != nil {
			metadata["isPlatformManagedCredentials"] = *req.Body.PlatformManaged
		}
		return h.presentMutation(ctx, actor, view, audit.EventTypeUpdateAppConnection, metadata)
	})
	mutation(r, http.MethodDelete, idPath, "delete"+op+"AppConnection", func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*connectionRes, error) {
		view, err := h.crud.Delete(ctx, actor, app, connectionID(req.ConnectionID))
		if err != nil {
			return nil, err
		}
		return h.presentMutation(ctx, actor, view, audit.EventTypeDeleteAppConnection, make(map[string]any))
	})
	mutation(r, http.MethodPost, idPath+"/rotate-credentials", "rotate"+op+"AppConnectionCredentials", func(ctx context.Context, actor *auth.Identity, req *connectionReq) (*connectionRes, error) {
		return nil, h.crud.Rotate(ctx, actor, app, connectionID(req.ConnectionID))
	})
}

func mutation[Req any](r *route.Router, method, path, op string, run func(context.Context, *auth.Identity, *Req) (*connectionRes, error)) {
	route.Register(r, route.Route[Req, connectionRes]{Method: method, Path: path, OperationID: op, Auth: machineAuth(), RateLimit: route.WriteLimit,
		Handler: func(ctx context.Context, req *Req) (*connectionRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return run(ctx, actor, req)
		},
	})
}
