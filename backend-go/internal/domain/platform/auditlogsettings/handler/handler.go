// Package handler exposes the audit log event-class settings over HTTP.
// Spec: backend/src/domains/platform/audit-log-storage/ee/router/{org-audit-log-router,project-audit-log-settings-router}.ts.
package handler

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/auditlogsettings/models"
	"github.com/infisical/api/internal/domain/platform/auditlogsettings/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Recorder writes the audit log of a settings change.
type Recorder interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

type Handler struct {
	svc      *service.Service
	recorder Recorder
}

func New(svc *service.Service, recorder Recorder) *Handler {
	return &Handler{svc: svc, recorder: recorder}
}

type (
	classSetting struct {
		EventClass string `json:"eventClass" doc:"The event class."`
		IsEnabled  bool   `json:"isEnabled" doc:"Whether events of this class are recorded."`
	}
	settingsRes struct {
		AuditLogSettings struct {
			EventClasses                []classSetting `json:"eventClasses"`
			ShouldUseNewPrivilegeSystem bool           `json:"shouldUseNewPrivilegeSystem"`
		} `json:"auditLogSettings"`
	}
	updateBody struct {
		EventClasses []classSetting `json:"eventClasses" validate:"required,min=1,max=4" doc:"The event classes to switch on or off."`
	}

	getProjectReq struct {
		ProjectID uuid.UUID `path:"projectId" doc:"The ID of the project."`
	}
	updateOrgReq struct {
		Body updateBody
	}
	updateProjectReq struct {
		ProjectID uuid.UUID `path:"projectId" doc:"The ID of the project."`
		Body      updateBody
	}
)

func toRes(view *service.View) *settingsRes {
	res := &settingsRes{}
	res.AuditLogSettings.ShouldUseNewPrivilegeSystem = view.UsesNewPrivilegeSystem
	res.AuditLogSettings.EventClasses = make([]classSetting, len(view.EventClasses))
	for i, setting := range view.EventClasses {
		res.AuditLogSettings.EventClasses[i] = classSetting{EventClass: string(setting.EventClass), IsEnabled: setting.IsEnabled}
	}
	return res
}

func toSettings(body *updateBody) ([]models.ClassSetting, error) {
	settings := make([]models.ClassSetting, len(body.EventClasses))
	for i, setting := range body.EventClasses {
		class := auditlog.EventClass(setting.EventClass)
		if !class.IsKnown() {
			return nil, errutil.Invalid("Invalid event class", "eventClasses", i, "eventClass")
		}
		settings[i] = models.ClassSetting{EventClass: class, IsEnabled: setting.IsEnabled}
	}
	return settings, nil
}

func changeEvent(scope string, body *updateBody) auditlog.Event {
	classes := make([]auditlog.UpdateAuditLogSettingsEventMetadataEventClassesItem, len(body.EventClasses))
	for i, setting := range body.EventClasses {
		classes[i] = auditlog.UpdateAuditLogSettingsEventMetadataEventClassesItem{EventClass: setting.EventClass, IsEnabled: setting.IsEnabled}
	}
	return auditlog.Event{
		Type:     auditlog.EventTypeUpdateAuditLogSettings,
		Metadata: auditlog.UpdateAuditLogSettingsEventMetadata{Scope: scope, EventClasses: classes},
	}
}

var (
	readAuth  = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	writeAuth = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	tags      = []string{"Audit Logs"}
)

// RegisterOrganization registers the routes; prefix is /api/v1/organization. The paths are registered whole rather than
// under a sub-router because other capabilities mount routes under the same prefix.
func (h *Handler) RegisterOrganization(r *route.Router, prefix string) {
	route.Register(r, route.Route[route.Empty, settingsRes]{
		Method: http.MethodGet, Path: prefix + "/audit-log-settings", OperationID: "getOrganizationAuditLogSettings",
		Description: "Get which audit log event classes the organization records", Tags: tags,
		RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, _ *route.Empty) (*settingsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.OrgSettings(ctx, actor)
			if err != nil {
				return nil, err
			}
			return toRes(view), nil
		},
	})

	route.Register(r, route.Route[updateOrgReq, settingsRes]{
		Method: http.MethodPut, Path: prefix + "/audit-log-settings", OperationID: "updateOrganizationAuditLogSettings",
		Description: "Update which audit log event classes the organization records. Requires the organization admin role.",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *updateOrgReq) (*settingsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			settings, err := toSettings(&req.Body)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.UpdateOrgSettings(ctx, actor, settings)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: changeEvent("organization", &req.Body)})
			return toRes(view), nil
		},
	})
}

// RegisterProject registers the routes; prefix is /api/v1/projects. The paths are registered whole rather than
// under a sub-router because other capabilities mount routes under the same prefix.
func (h *Handler) RegisterProject(r *route.Router, prefix string) {
	route.Register(r, route.Route[getProjectReq, settingsRes]{
		Method: http.MethodGet, Path: prefix + "/{projectId}/audit-log-settings", OperationID: "getProjectAuditLogSettings",
		Description: "Get which audit log event classes the project records", Tags: tags,
		RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: func(ctx context.Context, req *getProjectReq) (*settingsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			view, err := h.svc.ProjectSettings(ctx, actor, req.ProjectID.String())
			if err != nil {
				return nil, err
			}
			return toRes(view), nil
		},
	})

	route.Register(r, route.Route[updateProjectReq, settingsRes]{
		Method: http.MethodPut, Path: prefix + "/{projectId}/audit-log-settings", OperationID: "updateProjectAuditLogSettings",
		Description: "Update which audit log event classes the project records. Requires the project admin role.",
		Tags:        tags, RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: func(ctx context.Context, req *updateProjectReq) (*settingsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			settings, err := toSettings(&req.Body)
			if err != nil {
				return nil, err
			}
			projectID := req.ProjectID.String()
			view, err := h.svc.UpdateProjectSettings(ctx, actor, projectID, settings)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: changeEvent("project", &req.Body)})
			return toRes(view), nil
		},
	})
}
