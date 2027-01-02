// Package handler exposes HSM connectors over HTTP.
// Spec: backend/src/server/routes/v1/hsm-connector-router.ts, mounted at /api/v1/cert-manager/hsm-connectors.
package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/hsmconnector/models"
	"github.com/infisical/api/internal/domain/certificates/hsmconnector/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// ActiveProject resolves the Certificate Manager project a request acts on, as the TS
// inject-cert-manager-project-id plugin does for every /api/v1/cert-manager route: the project the request
// names, else the one in the organization's active-project cookie, else the organization's only or default one.
type ActiveProject interface {
	Resolve(ctx context.Context, actor *auth.Identity, explicitProjectID, cookieProjectID string) (string, error)
}

type AuditEventType string

const (
	AuditCreate AuditEventType = "create-hsm-connector"
	AuditUpdate AuditEventType = "update-hsm-connector"
	AuditDelete AuditEventType = "delete-hsm-connector"
	AuditTest   AuditEventType = "test-hsm-connector"
)

// AuditEvent is one HSM connector audit log entry. Only the fields of its Type are recorded.
type AuditEvent struct {
	Type          AuditEventType
	ProjectID     string
	ConnectorID   uuid.UUID
	Name          string
	GatewayID     *uuid.UUID
	GatewayPoolID *uuid.UUID
	FieldsUpdated []string
	TestOK        bool
	MemberCount   int
}

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, event AuditEvent) error
}

type Handler struct {
	svc      *service.Service
	projects ActiveProject
	audit    AuditLog
}

func New(svc *service.Service, projects ActiveProject, audit AuditLog) *Handler {
	return &Handler{svc: svc, projects: projects, audit: audit}
}

const activeProjectCookiePrefix = "infisical-cm-active-project-"

// activeProject runs on every route, including those that find the project from the connector, because the TS
// plugin rejects an invalid project or an organization without Certificate Manager before any handler runs.
func (h *Handler) activeProject(ctx context.Context, actor *auth.Identity, explicit *string) (string, error) {
	named := ""
	if explicit != nil {
		named = *explicit
	}
	fromCookie := ""
	if cookie, err := route.Request(ctx).Cookie(activeProjectCookiePrefix + actor.OrgID.String()); err == nil {
		fromCookie = cookie.Value
	}
	return h.projects.Resolve(ctx, actor, named, fromCookie)
}

// explicitProject picks the project a request names: the query string wins over the body.
func explicitProject(query, body *string) *string {
	if query != nil && *query != "" {
		return query
	}
	return body
}

func (h *Handler) Register(r *route.Router) {
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	// TODO(port): oauth-server. The TS read routes also accept OAuth tokens; the Go auth package has no OAuth mode yet.
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags := []string{"HSM Connectors"}

	route.Register(r, route.Route[createReq, connectorRes]{
		Method: http.MethodPost, Path: "/",
		OperationID: "createHsmConnector", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *createReq) (*connectorRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.activeProject(ctx, actor, explicitProject(req.ProjectID, req.Body.ProjectID))
			if err != nil {
				return nil, err
			}
			name, err := connectorName(req.Body.Name)
			if err != nil {
				return nil, err
			}
			if err := checkCreateBody(req); err != nil {
				return nil, err
			}
			v, err := h.svc.Create(ctx, actor, service.CreateInput{
				ProjectID: projectID, Name: name, Description: req.Body.Description,
				GatewayID: req.Body.GatewayID, GatewayPoolID: req.Body.GatewayPoolID,
				SlotLabel: req.Body.Credentials.SlotLabel, Pin: req.Body.Credentials.Pin,
				KeyNamePrefix: req.Body.Credentials.KeyNamePrefix,
			})
			if err != nil {
				return nil, err
			}
			rec := v.Connector.Record()
			if err := h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditCreate, ProjectID: rec.ProjectID, ConnectorID: rec.ID, Name: rec.Name,
				GatewayID: rec.GatewayID, GatewayPoolID: rec.GatewayPoolID,
			}); err != nil {
				return nil, err
			}
			return &connectorRes{HsmConnector: toConnector(v)}, nil
		},
	})

	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/",
		OperationID: "listHsmConnectors", Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *listReq) (*listRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.activeProject(ctx, actor, req.ProjectID)
			if err != nil {
				return nil, err
			}
			views, err := h.svc.List(ctx, actor, projectID)
			if err != nil {
				return nil, err
			}
			res := &listRes{HsmConnectors: make([]hsmConnector, len(views))}
			for i, v := range views {
				res.HsmConnectors[i] = toConnector(v)
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[connectorReq, connectorRes]{
		Method: http.MethodGet, Path: "/{connectorId}",
		OperationID: "getHsmConnector", Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *connectorReq) (*connectorRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if _, err := h.activeProject(ctx, actor, req.ProjectID); err != nil {
				return nil, err
			}
			v, err := h.svc.Get(ctx, actor, req.ConnectorID)
			if err != nil {
				return nil, err
			}
			return &connectorRes{HsmConnector: toConnector(v)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, connectorRes]{
		Method: http.MethodPatch, Path: "/{connectorId}",
		OperationID: "updateHsmConnector", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *updateReq) (*connectorRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if _, err := h.activeProject(ctx, actor, explicitProject(req.ProjectID, req.Body.ProjectID)); err != nil {
				return nil, err
			}
			in, fieldsUpdated, err := updateInput(req)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.Update(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			rec := v.Connector.Record()
			if err := h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditUpdate, ProjectID: rec.ProjectID, ConnectorID: rec.ID, Name: rec.Name, FieldsUpdated: fieldsUpdated,
			}); err != nil {
				return nil, err
			}
			return &connectorRes{HsmConnector: toConnector(v)}, nil
		},
	})

	route.Register(r, route.Route[connectorReq, deleteRes]{
		Method: http.MethodDelete, Path: "/{connectorId}",
		OperationID: "deleteHsmConnector", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *connectorReq) (*deleteRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if _, err := h.activeProject(ctx, actor, req.ProjectID); err != nil {
				return nil, err
			}
			deleted, err := h.svc.Delete(ctx, actor, req.ConnectorID)
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditDelete, ProjectID: deleted.ProjectID(), ConnectorID: deleted.ID(), Name: deleted.Name(),
			}); err != nil {
				return nil, err
			}
			return &deleteRes{ID: deleted.ID()}, nil
		},
	})

	route.Register(r, route.Route[connectorReq, testRes]{
		Method: http.MethodPost, Path: "/{connectorId}/test",
		OperationID: "testHsmConnector", Tags: tags, RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *connectorReq) (*testRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if _, err := h.activeProject(ctx, actor, req.ProjectID); err != nil {
				return nil, err
			}
			connector, result, err := h.svc.Test(ctx, actor, req.ConnectorID)
			if err != nil {
				return nil, err
			}
			if err := h.audit.Record(ctx, actor, AuditEvent{
				Type: AuditTest, ProjectID: connector.ProjectID(), ConnectorID: req.ConnectorID, Name: connector.Name(),
				TestOK: result.OK, MemberCount: len(result.Members),
			}); err != nil {
				return nil, err
			}
			return toTestRes(result), nil
		},
	})

	route.Register(r, route.Route[linkedResourcesReq, linkedResourcesRes]{
		Method: http.MethodGet, Path: "/{connectorId}/linked-resources",
		OperationID: "listHsmConnectorLinkedResources", Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *linkedResourcesReq) (*linkedResourcesRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if _, err := h.activeProject(ctx, actor, req.ProjectID); err != nil {
				return nil, err
			}
			linked, err := h.svc.ListLinkedResources(ctx, actor, req.ConnectorID, req.Offset, req.Limit)
			if err != nil {
				return nil, err
			}
			return toLinkedResourcesRes(linked), nil
		},
	})

	route.Register(r, route.Route[keysReq, keysRes]{
		Method: http.MethodGet, Path: "/{connectorId}/keys",
		OperationID: "listHsmConnectorKeys", Tags: tags, RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *keysReq) (*keysRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			projectID, err := h.activeProject(ctx, actor, req.ProjectID)
			if err != nil {
				return nil, err
			}
			label, err := models.NewKeyLabel(req.Label)
			if err != nil {
				return nil, err
			}
			keys, err := h.svc.ListKeys(ctx, actor, req.ConnectorID, projectID, label)
			if err != nil {
				return nil, err
			}
			res := &keysRes{Keys: make([]hsmKey, len(keys))}
			for i, k := range keys {
				res.Keys[i] = hsmKey{KeyID: k.KeyID, KeyAlgorithm: k.KeyAlgorithm}
			}
			return res, nil
		},
	})
}
