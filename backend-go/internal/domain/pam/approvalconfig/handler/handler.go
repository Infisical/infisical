// Package handler exposes a PAM folder's approval configuration.
// Spec: backend/src/ee/routes/v1/pam-routers/pam-approval-configuration-router.ts.
package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/approvalconfig/models"
	"github.com/infisical/api/internal/domain/pam/approvalconfig/service"
	approvalhandler "github.com/infisical/api/internal/domain/platform/approvals/handler"
	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/projectid"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// AuditEvent is the pam-approval-config-update entry.
type AuditEvent struct {
	ProjectID      string
	FolderID       uuid.UUID
	Result         *service.SetResult
	EmailApprovers *bool
	SlackApprovers *models.SlackApprovers
}

type AuditLog interface {
	RecordConfigUpdated(ctx context.Context, actor *auth.Identity, event AuditEvent) error
}

type Handler struct {
	svc        *service.Service
	audit      AuditLog
	pamProject func(http.Handler) http.Handler
}

func New(svc *service.Service, audit AuditLog, pamProject func(http.Handler) http.Handler) *Handler {
	return &Handler{svc: svc, audit: audit, pamProject: pamProject}
}

type (
	Approver struct {
		Type string `json:"type" validate:"required,oneof=user group" enum:"user,group"`
		ID   string `json:"id" validate:"required,uuid"`
	}
	Step struct {
		Approvers []Approver `json:"approvers"`
	}
	Channel struct {
		ID   string `json:"id" validate:"required,min=1,max=64"`
		Name string `json:"name" validate:"required,min=1,max=256"`
	}
	NotificationConfig struct {
		ID                    uuid.UUID `json:"id"`
		WorkflowIntegrationID uuid.UUID `json:"workflowIntegrationId"`
		Integration           string    `json:"integration"`
		IntegrationSlug       string    `json:"integrationSlug"`
		Channels              []Channel `json:"channels"`
		Events                []string  `json:"events"`
	}
	SlackApprovers struct {
		WorkflowIntegrationID *uuid.UUID `json:"workflowIntegrationId"`
		AllowDecisions        bool       `json:"allowDecisions"`
		IntegrationSlug       *string    `json:"integrationSlug"`
	}

	folderReq struct {
		FolderID uuid.UUID `path:"folderId"`
	}
	getRes struct {
		Steps                   []Step                       `json:"steps"`
		NotificationConfigs     []NotificationConfig         `json:"notificationConfigs"`
		BreakGlassUsers         []Approver                   `json:"breakGlassUsers"`
		AutoApproval            approvalhandler.AutoApproval `json:"autoApproval"`
		EmailApproversOnRequest bool                         `json:"emailApproversOnRequest"`
		SlackApprovers          SlackApprovers               `json:"slackApprovers"`
	}

	autoApprovalBody struct {
		Inputs []struct {
			ConnectionID string `json:"connectionId" validate:"required,uuid"`
			Subject      string `json:"subject" validate:"required,max=64"`
		} `json:"inputs" validate:"max=10,dive"`
		Rules []struct {
			Name       string `json:"name" validate:"required,max=128"`
			Conditions []struct {
				ConnectionID         *string  `json:"connectionId" validate:"omitempty,uuid"`
				Subject              string   `json:"subject" validate:"required,max=64"`
				Constraint           string   `json:"constraint" validate:"required,max=64"`
				Values               []string `json:"values" validate:"max=50,dive,required,max=255"`
				Prompt               *string  `json:"prompt" validate:"omitempty,max=4000"`
				ContextConnectionIDs []string `json:"contextConnectionIds" validate:"max=10,dive,uuid"`
			} `json:"conditions" validate:"min=1,max=20,dive"`
		} `json:"rules" validate:"max=20,dive"`
	}
	putReq struct {
		FolderID uuid.UUID `path:"folderId"`
		Body     struct {
			Steps []struct {
				Approvers []Approver `json:"approvers" validate:"max=100,dive"`
			} `json:"steps" validate:"max=1,dive"`
			NotificationConfigs *[]struct {
				WorkflowIntegrationID uuid.UUID `json:"workflowIntegrationId" validate:"required"`
				Channels              []Channel `json:"channels" validate:"min=1,max=20,dive"`
				Events                []string  `json:"events" validate:"min=1,dive,oneof=access-requested access-request-approved access-request-denied access-request-bypassed"`
			} `json:"notificationConfigs" validate:"omitempty,max=10,dive"`
			BreakGlassUsers         *[]Approver       `json:"breakGlassUsers" validate:"omitempty,max=20,dive" doc:"Users and groups allowed to grant themselves access without an approver. Omitted leaves the stored list unchanged; an empty array clears it."`
			AutoApproval            *autoApprovalBody `json:"autoApproval"`
			EmailApproversOnRequest *bool             `json:"emailApproversOnRequest"`
			SlackApprovers          *struct {
				WorkflowIntegrationID *uuid.UUID `json:"workflowIntegrationId"`
				AllowDecisions        *bool      `json:"allowDecisions" validate:"required"`
			} `json:"slackApprovers"`
		}
	}
	putRes struct {
		PolicyID *string `json:"policyId"`
	}

	matchesReq struct {
		FolderID              uuid.UUID `path:"folderId" doc:"The PAM folder whose approvers are looked up."`
		WorkflowIntegrationID uuid.UUID `query:"workflowIntegrationId" validate:"required" doc:"The Slack integration whose workspace is searched."`
		Approvers             string    `query:"approvers" validate:"max=4096" doc:"The approvers to look up, as a comma-separated list of type:id."`
	}
	approverMatch struct {
		Approver
		Matched int  `json:"matched"`
		Total   int  `json:"total"`
		Checked bool `json:"checked"`
	}
	matchesRes struct {
		Readiness string          `json:"readiness"`
		Approvers []approverMatch `json:"approvers"`
	}
)

func toApprovers(in []Approver) []approvalmodels.Approver {
	out := make([]approvalmodels.Approver, 0, len(in))
	for _, a := range in {
		out = append(out, approvalmodels.Approver{Type: approvalmodels.ApproverType(a.Type), ID: a.ID})
	}
	return out
}

func fromApprovers(in []approvalmodels.Approver) []Approver {
	out := make([]Approver, 0, len(in))
	for _, a := range in {
		out = append(out, Approver{Type: string(a.Type), ID: a.ID})
	}
	return out
}

func (b *autoApprovalBody) toModel() *approvalmodels.AutoApprovalConfig {
	if b == nil {
		return nil
	}
	config := &approvalmodels.AutoApprovalConfig{}
	for _, input := range b.Inputs {
		config.Inputs = append(config.Inputs, approvalmodels.AutoApprovalInput{ConnectionID: input.ConnectionID, Subject: input.Subject})
	}
	for _, rule := range b.Rules {
		built := approvalmodels.AutoApprovalRule{Name: rule.Name}
		for _, c := range rule.Conditions {
			built.Conditions = append(built.Conditions, approvalmodels.AutoApprovalCondition{
				ConnectionID: c.ConnectionID, Subject: c.Subject, Constraint: c.Constraint, Values: c.Values,
				Prompt: c.Prompt, ContextConnectionIDs: c.ContextConnectionIDs,
			})
		}
		config.Rules = append(config.Rules, built)
	}
	return config
}

func toAutoApproval(config *approvalmodels.AutoApprovalConfig) approvalhandler.AutoApproval {
	out := approvalhandler.AutoApproval{Inputs: []approvalhandler.AutoApprovalInput{}, Rules: []approvalhandler.AutoApprovalRule{}}
	if config == nil {
		return out
	}
	for _, input := range config.Inputs {
		out.Inputs = append(out.Inputs, approvalhandler.AutoApprovalInput{ID: input.ID, ConnectionID: input.ConnectionID, Subject: input.Subject})
	}
	for _, rule := range config.Rules {
		wire := approvalhandler.AutoApprovalRule{ID: rule.ID, Name: rule.Name, Conditions: []approvalhandler.AutoApprovalCondition{}}
		for _, c := range rule.Conditions {
			wire.Conditions = append(wire.Conditions, approvalhandler.AutoApprovalCondition{
				ID: c.ID, ConnectionID: c.ConnectionID, Subject: c.Subject, Constraint: c.Constraint, Values: c.Values,
				Prompt: c.Prompt, ContextConnectionIDs: c.ContextConnectionIDs,
			})
		}
		out.Rules = append(out.Rules, wire)
	}
	return out
}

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

const approversFormat = "Pass up to 50 approvers as a comma-separated list of type:id, such as user:<id>,group:<id>"

func parseApprovers(value string) ([]approvalmodels.Approver, error) {
	var out []approvalmodels.Approver
	for _, entry := range strings.Split(value, ",") {
		if entry == "" {
			continue
		}
		kind, id, _ := strings.Cut(entry, ":")
		if _, err := uuid.Parse(id); err != nil || (kind != "user" && kind != "group") {
			return nil, errutil.Invalid(approversFormat, "approvers")
		}
		out = append(out, approvalmodels.Approver{Type: approvalmodels.ApproverType(kind), ID: id})
	}
	if len(out) > 50 {
		return nil, errutil.Invalid(approversFormat, "approvers")
	}
	return out, nil
}

// Register mounts the routes under /api/v1/pam/folders.
func (h *Handler) Register(r *route.Router) {
	auth := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	middleware := []func(http.Handler) http.Handler{h.pamProject}

	route.Register(r, route.Route[folderReq, getRes]{
		Method: http.MethodGet, Path: "/{folderId}/approval-configuration", OperationID: "getPamFolderApprovalConfiguration",
		Hidden: true, Auth: auth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *folderReq) (*getRes, error) {
			actor, projectID, err := pamRequest(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.Get(ctx, actor, projectID, req.FolderID)
			if err != nil {
				return nil, err
			}
			out := &getRes{
				Steps: []Step{}, NotificationConfigs: []NotificationConfig{}, BreakGlassUsers: fromApprovers(config.BreakGlassUsers),
				AutoApproval: toAutoApproval(config.AutoApproval), EmailApproversOnRequest: config.EmailApproversOnRequest,
				SlackApprovers: SlackApprovers{
					WorkflowIntegrationID: config.SlackApprovers.WorkflowIntegrationID,
					AllowDecisions:        config.SlackApprovers.AllowDecisions, IntegrationSlug: config.SlackIntegrationSlug,
				},
			}
			for _, step := range config.Steps {
				out.Steps = append(out.Steps, Step{Approvers: fromApprovers(step.Approvers)})
			}
			for _, c := range config.NotificationConfigs {
				wire := NotificationConfig{
					ID: c.ID, WorkflowIntegrationID: c.WorkflowIntegrationID, Integration: c.Provider, IntegrationSlug: c.Slug,
					Channels: []Channel{}, Events: []string{},
				}
				for _, ch := range c.Channels {
					wire.Channels = append(wire.Channels, Channel{ID: ch.ID, Name: ch.Name})
				}
				for _, e := range c.Events {
					wire.Events = append(wire.Events, string(e))
				}
				out.NotificationConfigs = append(out.NotificationConfigs, wire)
			}
			return out, nil
		},
	})

	route.Register(r, route.Route[putReq, putRes]{
		Method: http.MethodPut, Path: "/{folderId}/approval-configuration", OperationID: "updatePamFolderApprovalConfiguration",
		Hidden: true, Auth: auth, RateLimit: route.WriteLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *putReq) (*putRes, error) {
			actor, projectID, err := pamRequest(ctx)
			if err != nil {
				return nil, err
			}
			in := &service.SetInput{AutoApproval: req.Body.AutoApproval.toModel(), EmailApproversOnRequest: req.Body.EmailApproversOnRequest}
			for _, step := range req.Body.Steps {
				in.Steps = append(in.Steps, toApprovers(step.Approvers))
			}
			if req.Body.BreakGlassUsers != nil {
				users := toApprovers(*req.Body.BreakGlassUsers)
				in.BreakGlassUsers = &users
			}
			if req.Body.NotificationConfigs != nil {
				configs := []service.NotificationConfigInput{}
				for _, c := range *req.Body.NotificationConfigs {
					config := service.NotificationConfigInput{WorkflowIntegrationID: c.WorkflowIntegrationID}
					for _, ch := range c.Channels {
						config.Channels = append(config.Channels, models.NotificationChannel{ID: ch.ID, Name: ch.Name})
					}
					for _, e := range c.Events {
						config.Events = append(config.Events, models.NotificationEvent(e))
					}
					configs = append(configs, config)
				}
				in.NotificationConfigs = &configs
			}
			if sa := req.Body.SlackApprovers; sa != nil {
				in.SlackApprovers = &models.SlackApprovers{WorkflowIntegrationID: sa.WorkflowIntegrationID, AllowDecisions: *sa.AllowDecisions}
			}
			result, err := h.svc.Set(ctx, actor, projectID, req.FolderID, in)
			if err != nil {
				return nil, err
			}
			if err := h.audit.RecordConfigUpdated(ctx, actor, AuditEvent{
				ProjectID: projectID, FolderID: req.FolderID, Result: result,
				EmailApprovers: req.Body.EmailApproversOnRequest, SlackApprovers: in.SlackApprovers,
			}); err != nil {
				return nil, err
			}
			return &putRes{PolicyID: result.PolicyID}, nil
		},
	})

	route.Register(r, route.Route[matchesReq, matchesRes]{
		Method: http.MethodGet, Path: "/{folderId}/approval-configuration/slack-matches", OperationID: "getPamFolderSlackApproverMatches",
		Description: "Look up which of a folder's approvers have a Slack account in a Slack integration's workspace",
		Hidden:      true, Auth: auth, RateLimit: route.ReadLimit, Middleware: middleware,
		Handler: func(ctx context.Context, req *matchesReq) (*matchesRes, error) {
			approvers, err := parseApprovers(req.Approvers)
			if err != nil {
				return nil, err
			}
			actor, projectID, err := pamRequest(ctx)
			if err != nil {
				return nil, err
			}
			matches, err := h.svc.SlackApproverMatches(ctx, actor, projectID, req.FolderID, req.WorkflowIntegrationID, approvers)
			if err != nil {
				return nil, err
			}
			res := &matchesRes{Readiness: matches.Readiness, Approvers: make([]approverMatch, 0, len(matches.Approvers))}
			for _, m := range matches.Approvers {
				res.Approvers = append(res.Approvers, approverMatch{
					Approver: Approver{Type: string(m.Approver.Type), ID: m.Approver.ID}, Matched: m.Matched, Total: m.Total, Checked: m.Checked,
				})
			}
			return res, nil
		},
	})
}
