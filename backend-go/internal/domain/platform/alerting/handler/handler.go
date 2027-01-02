package handler

import (
	"context"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/alerting/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type Reader interface {
	Get(context.Context, *auth.Identity, string) (*service.AlertView, error)
	List(context.Context, *auth.Identity, service.ListInput) ([]service.AlertView, error)
	CountAlertsBySlackIntegration(context.Context, *auth.Identity, string) (int, error)
}
type Writer interface {
	Create(context.Context, *auth.Identity, *service.CreateInput) (*service.AlertView, error)
	Update(context.Context, *auth.Identity, string, service.UpdateInput) (*service.AlertView, error)
	Delete(context.Context, *auth.Identity, string) (*service.AlertView, error)
}
type Tester interface {
	TestChannel(context.Context, *auth.Identity, service.TestChannelInput) (service.ChannelTestResult, error)
}
type Recorder interface {
	Audit(context.Context, *auth.Identity, *string, string, map[string]any) error
	AlertTelemetry(context.Context, *auth.Identity, service.TelemetryAction, *service.AlertView)
}
type Handler struct {
	reader   Reader
	writer   Writer
	tester   Tester
	recorder Recorder
}

func New(reader Reader, writer Writer, tester Tester, recorder Recorder) *Handler {
	return &Handler{reader: reader, writer: writer, tester: tester, recorder: recorder}
}
func modes() route.AuthSpec {
	return route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
}

func (h *Handler) Register(r *route.Router) {
	tags := []string{"Alerting"}
	route.Register(r, route.Route[createReq, alertRes]{Method: http.MethodPost, Path: "/", OperationID: "createAlert", Tags: tags, Auth: modes(), RateLimit: route.WriteLimit, Handler: h.create,
		Description: "Create an alert that notifies its channels when an event happens to a resource."})
	route.Register(r, route.Route[listReq, listRes]{Method: http.MethodGet, Path: "/", OperationID: "listAlerts", Tags: tags, Auth: modes(), RateLimit: route.ReadLimit, Handler: h.list,
		Description: "List the alerts on a resource type."})
	route.Register(r, route.Route[alertReq, alertRes]{Method: http.MethodGet, Path: "/{alertId}", OperationID: "getAlertById", Tags: tags, Auth: modes(), RateLimit: route.ReadLimit, Handler: h.get,
		Description: "Get an alert by ID."})
	route.Register(r, route.Route[updateReq, alertRes]{Method: http.MethodPatch, Path: "/{alertId}", OperationID: "updateAlert", Tags: tags, Auth: modes(), RateLimit: route.WriteLimit, Handler: h.update,
		Description: "Update an alert."})
	route.Register(r, route.Route[alertReq, deleteRes]{Method: http.MethodDelete, Path: "/{alertId}", OperationID: "deleteAlert", Tags: tags, Auth: modes(), RateLimit: route.WriteLimit, Handler: h.delete,
		Description: "Delete an alert and its channels."})
	route.Register(r, route.Route[testReq, testRes]{Method: http.MethodPost, Path: "/channels/test", OperationID: "testAlertChannel", Auth: modes(), RateLimit: route.WriteLimit, Handler: h.testChannel,
		Description: "Send a test notification through a saved channel or a channel described in the request."})
}
func (h *Handler) RegisterSlack(r *route.Router) {
	route.Register(r, route.Route[countReq, countRes]{Method: http.MethodGet, Path: "/api/v1/workflow-integrations/slack/{id}/alert-count", OperationID: "getSlackIntegrationAlertCount", Auth: modes(), RateLimit: route.ReadLimit, Handler: h.count})
}
func (h *Handler) auditChange(ctx context.Context, actor *auth.Identity, a *service.AlertView, event string, action service.TelemetryAction) error {
	if h.recorder == nil {
		return nil
	}
	if err := h.recorder.Audit(ctx, actor, a.ProjectID, event, map[string]any{"alertId": a.ID, "name": a.Name, "resourceType": a.ResourceType, "resourceId": a.ResourceID, "resourceName": a.ResourceName, "eventType": a.EventType}); err != nil {
		return err
	}
	h.recorder.AlertTelemetry(ctx, actor, action, a)
	return nil
}
func (h *Handler) create(ctx context.Context, req *createReq) (*alertRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := &req.Body
	if err := trimField(&b.ResourceType, 255, "resourceType"); err != nil {
		return nil, err
	}
	if err := trimField(&b.EventType, 255, "eventType"); err != nil {
		return nil, err
	}
	if err := trimField(b.ProjectID, 36, "projectId"); err != nil {
		return nil, err
	}
	d, err := description(b.Description, false)
	if err != nil {
		return nil, err
	}
	in := service.CreateInput{Name: b.Name, ResourceType: b.ResourceType, EventType: b.EventType, ResourceID: b.ResourceID, ProjectID: b.ProjectID, Condition: b.Condition, Enabled: b.Enabled}
	if d != nil {
		in.Description = *d
	}
	in.Channels, err = channelInputs(b.Channels, true)
	if err != nil {
		return nil, err
	}
	a, err := h.writer.Create(ctx, actor, &in)
	if err != nil {
		return nil, err
	}
	if err := h.auditChange(ctx, actor, a, service.AuditCreate, "create"); err != nil {
		return nil, err
	}
	return &alertRes{Alert: view(a)}, nil
}
func (h *Handler) list(ctx context.Context, req *listReq) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if err := trimField(&req.ResourceType, 255, "resourceType"); err != nil {
		return nil, err
	}
	if err := trimField(req.ProjectID, 36, "projectId"); err != nil {
		return nil, err
	}
	in := service.ListInput{ResourceType: req.ResourceType, ProjectID: req.ProjectID, ResourceID: req.ResourceID}
	if req.Enabled != nil {
		enabled := *req.Enabled == "true"
		in.Enabled = &enabled
	}
	alerts, err := h.reader.List(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	out := &listRes{Alerts: make([]alertView, 0, len(alerts))}
	for i := range alerts {
		out.Alerts = append(out.Alerts, view(&alerts[i]))
	}
	return out, nil
}
func (h *Handler) get(ctx context.Context, req *alertReq) (*alertRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	a, err := h.reader.Get(ctx, actor, req.ID)
	if err != nil {
		return nil, err
	}
	return &alertRes{Alert: view(a)}, nil
}
func (h *Handler) update(ctx context.Context, req *updateReq) (*alertRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := &req.Body
	d, err := description(b.Description, true)
	if err != nil {
		return nil, err
	}
	channels, err := channelInputs(b.Channels, false)
	if err != nil {
		return nil, err
	}
	a, err := h.writer.Update(ctx, actor, req.ID, service.UpdateInput{Name: b.Name, Description: d, Condition: b.Condition, Enabled: b.Enabled, Channels: channels})
	if err != nil {
		return nil, err
	}
	if err := h.auditChange(ctx, actor, a, service.AuditUpdate, "update"); err != nil {
		return nil, err
	}
	return &alertRes{Alert: view(a)}, nil
}
func (h *Handler) delete(ctx context.Context, req *alertReq) (*deleteRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	a, err := h.writer.Delete(ctx, actor, req.ID)
	if err != nil {
		return nil, err
	}
	if err := h.auditChange(ctx, actor, a, service.AuditDelete, "delete"); err != nil {
		return nil, err
	}
	return &deleteRes{Alert: deletedID{ID: a.ID}}, nil
}
func (h *Handler) count(ctx context.Context, req *countReq) (*countRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	count, err := h.reader.CountAlertsBySlackIntegration(ctx, actor, req.ID)
	if err != nil {
		return nil, err
	}
	return &countRes{AlertCount: count}, nil
}
func (h *Handler) testChannel(ctx context.Context, req *testReq) (*testRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := &req.Body
	if err := trimField(&b.ResourceType, 255, "resourceType"); err != nil {
		return nil, err
	}
	if err := trimField(b.ProjectID, 36, "projectId"); err != nil {
		return nil, err
	}
	d, err := description(b.Description, false)
	if err != nil {
		return nil, err
	}
	ch, err := channelInput(channel{Type: b.Type, Config: b.Config, Recipients: b.Recipients}, nil)
	if err != nil {
		return nil, err
	}
	ch.Name = nil
	if ch.Config == nil {
		ch.Config = service.Config{}
	}
	in := service.TestChannelInput{ResourceType: b.ResourceType, ResourceID: b.ResourceID, ProjectID: b.ProjectID, AlertID: b.AlertID, ChannelID: b.ChannelID, Channel: ch}
	if d != nil {
		in.Description = *d
	}
	result, err := h.tester.TestChannel(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	if result.RetryAfterSeconds > 0 {
		return nil, errutil.RateLimit("You already sent a %s test in the last minute. Try again in %ds.", b.Type, result.RetryAfterSeconds)
	}
	if h.recorder != nil {
		metadata := map[string]any{"channelType": b.Type, "resourceType": b.ResourceType, "success": result.Success}
		if b.ChannelID != "" {
			metadata["channelId"] = b.ChannelID
		}
		if result.ChannelName != nil {
			metadata["channelName"] = *result.ChannelName
		}
		if b.ResourceID != nil {
			metadata["resourceId"] = *b.ResourceID
		}
		if result.ResourceName != nil {
			metadata["resourceName"] = *result.ResourceName
		}
		if result.DeliveredTo != 0 {
			metadata["deliveredTo"] = result.DeliveredTo
		}
		if result.Error != "" {
			metadata["error"] = result.Error
		}
		if err := h.recorder.Audit(ctx, actor, result.ProjectID, service.AuditTest, metadata); err != nil {
			return nil, err
		}
	}
	return &testRes{Success: result.Success, Error: result.Error, DeliveredTo: result.DeliveredTo}, nil
}
