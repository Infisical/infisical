package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"unicode/utf16"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/clients/microsoftteams"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type TeamsAudit interface {
	RecordTeamsEvent(context.Context, *auth.Identity, audit.EventType, any)
}

type MicrosoftTeams struct {
	service *service.MicrosoftTeams
	audit   TeamsAudit
}

func NewMicrosoftTeams(service *service.MicrosoftTeams, audit TeamsAudit) *MicrosoftTeams {
	return &MicrosoftTeams{service: service, audit: audit}
}

type teamsResponse struct {
	ID          string          `json:"id"`
	Slug        string          `json:"slug"`
	Description *string         `json:"description"`
	Integration models.Provider `json:"integration"`
	TenantID    string          `json:"tenantId"`
	Status      models.Status   `json:"status"`
}

func teamsResponseFor(integration *models.WorkflowIntegration) (*teamsResponse, error) {
	installation, err := integration.MicrosoftTeamsInstallation()
	if err != nil {
		return nil, err
	}
	return &teamsResponse{
		ID: integration.ID(), Slug: integration.Slug(), Description: integration.Description(),
		Integration: integration.Provider(), TenantID: installation.TenantID, Status: integration.Status(),
	}, nil
}

func (r teamsResponse) metadata() map[string]any {
	return map[string]any{"id": r.ID, "slug": r.Slug, "tenantId": r.TenantID}
}

type teamsClientIDResponse struct {
	ClientID string `json:"clientId"`
}

type completeTeamsReq struct {
	Body struct {
		RedirectURI *string `json:"redirectUri" validate:"required"`
		TenantID    string  `json:"tenantId" validate:"required,uuid"`
		Slug        string  `json:"slug" validate:"required"`
		Description *string `json:"description" validate:"omitempty,max=255"`
		Code        *string `json:"code" validate:"required"`
	}
}

type teamsIDReq struct {
	ID string `path:"id" validate:"required,uuid"`
}

type teamsChannelsReq struct {
	ID string `path:"workflowIntegrationId" validate:"required,uuid"`
}

type updateTeamsReq struct {
	ID   string `path:"id" validate:"required,uuid"`
	Body struct {
		Slug        *string `json:"slug"`
		Description *string `json:"description" validate:"omitempty,max=255"`
	}
}

type teamsMessageReq struct {
	Body json.RawMessage
}

type teamsEmpty struct{}

func (*teamsEmpty) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.WriteHeader(http.StatusOK)
	return nil
}

func validateCompleteTeams(_ context.Context, req *completeTeamsReq) error {
	if err := validateSlackSlug(&req.Body.Slug); err != nil {
		return err
	}
	if len(utf16.Encode([]rune(strings.TrimSpace(*req.Body.RedirectURI)))) > 2048 {
		return errutil.Invalid("String must contain at most 2048 character(s)", "redirectUri")
	}
	if len(utf16.Encode([]rune(strings.TrimSpace(*req.Body.Code)))) > 4096 {
		return errutil.Invalid("String must contain at most 4096 character(s)", "code")
	}
	return nil
}

func (h *MicrosoftTeams) Register(r *route.Router) {
	readAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	writeAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	route.Register(r, route.Route[route.Empty, teamsClientIDResponse]{
		Method: http.MethodGet, Path: "/client-id", OperationID: "getMicrosoftTeamsClientId", Auth: readAuth, RateLimit: route.ReadLimit,
		Handler: h.clientID,
	})
	route.Register(r, route.Route[completeTeamsReq, teamsEmpty]{
		Method: http.MethodPost, Path: "/", OperationID: "completeMicrosoftTeamsIntegration", Auth: route.Auth(auth.AuthModeJWT), RateLimit: route.WriteLimit,
		Validate: validateCompleteTeams, Handler: h.complete,
	})
	route.Register(r, route.Route[route.Empty, []teamsResponse]{
		Method: http.MethodGet, Path: "/", OperationID: "listMicrosoftTeamsIntegrations", Auth: readAuth, RateLimit: route.ReadLimit,
		Handler: h.list,
	})
	route.Register(r, route.Route[teamsIDReq, teamsEmpty]{
		Method: http.MethodPost, Path: "/{id}/installation-status", OperationID: "checkMicrosoftTeamsInstallationStatus", Auth: writeAuth, RateLimit: route.ReadLimit,
		Handler: h.checkInstallation,
	})
	route.Register(r, route.Route[teamsIDReq, teamsResponse]{
		Method: http.MethodDelete, Path: "/{id}", OperationID: "deleteMicrosoftTeamsIntegration", Auth: writeAuth, RateLimit: route.WriteLimit,
		Handler: h.delete,
	})
	route.Register(r, route.Route[teamsIDReq, teamsResponse]{
		Method: http.MethodGet, Path: "/{id}", OperationID: "getMicrosoftTeamsIntegration", Auth: readAuth, RateLimit: route.ReadLimit,
		Handler: h.get,
	})
	route.Register(r, route.Route[updateTeamsReq, teamsResponse]{
		Method: http.MethodPatch, Path: "/{id}", OperationID: "updateMicrosoftTeamsIntegration", Auth: writeAuth, RateLimit: route.WriteLimit,
		Validate: func(_ context.Context, req *updateTeamsReq) error {
			if req.Body.Slug == nil {
				return nil
			}
			return validateSlackSlug(req.Body.Slug)
		}, Handler: h.update,
	})
	route.Register(r, route.Route[teamsChannelsReq, []microsoftteams.Team]{
		Method: http.MethodGet, Path: "/{workflowIntegrationId}/teams", OperationID: "listMicrosoftTeamsIntegrationTeams", Auth: readAuth, RateLimit: route.ReadLimit,
		Handler: h.teams,
	})
	route.Register(r, route.Route[teamsMessageReq, teamsEmpty]{
		Method: http.MethodPost, Path: "/message-endpoint", OperationID: "handleMicrosoftTeamsMessageEndpoint", RateLimit: route.WriteLimit,
		Handler: h.message,
	})
}

func (h *MicrosoftTeams) clientID(ctx context.Context, _ *route.Empty) (*teamsClientIDResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	id, err := h.service.GetClientID(ctx, actor)
	return &teamsClientIDResponse{ClientID: id}, err
}

func (h *MicrosoftTeams) complete(ctx context.Context, req *completeTeamsReq) (*teamsEmpty, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	_, err = h.service.Complete(ctx, actor, service.CompleteTeamsInput{
		TenantID: req.Body.TenantID, Slug: req.Body.Slug, Description: req.Body.Description,
		Code: strings.TrimSpace(*req.Body.Code), RedirectURI: strings.TrimSpace(*req.Body.RedirectURI),
	})
	if err != nil {
		return nil, err
	}
	metadata := map[string]any{"tenantId": req.Body.TenantID, "slug": req.Body.Slug}
	if req.Body.Description != nil {
		metadata["description"] = *req.Body.Description
	}
	h.audit.RecordTeamsEvent(ctx, actor, audit.EventTypeMicrosoftTeamsWorkflowIntegrationCreate, metadata)
	return nil, nil
}

func (h *MicrosoftTeams) list(ctx context.Context, _ *route.Empty) (*[]teamsResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	integrations, err := h.service.List(ctx, actor)
	if err != nil {
		return nil, err
	}
	out := make([]teamsResponse, 0, len(integrations))
	for _, item := range integrations {
		res, err := teamsResponseFor(item)
		if err != nil {
			return nil, err
		}
		out = append(out, *res)
	}
	h.audit.RecordTeamsEvent(ctx, actor, audit.EventTypeMicrosoftTeamsWorkflowIntegrationList, struct{}{})
	return &out, nil
}

func (h *MicrosoftTeams) get(ctx context.Context, req *teamsIDReq) (*teamsResponse, error) {
	return h.one(ctx, req.ID, h.service.GetByID, audit.EventTypeMicrosoftTeamsWorkflowIntegrationGet)
}

func (h *MicrosoftTeams) delete(ctx context.Context, req *teamsIDReq) (*teamsResponse, error) {
	return h.one(ctx, req.ID, h.service.Delete, audit.EventTypeMicrosoftTeamsWorkflowIntegrationDelete)
}

func (h *MicrosoftTeams) one(ctx context.Context, id string, load func(context.Context, *auth.Identity, string) (*models.WorkflowIntegration, error), event audit.EventType) (*teamsResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	item, err := load(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	res, err := teamsResponseFor(item)
	if err != nil {
		return nil, err
	}
	h.audit.RecordTeamsEvent(ctx, actor, event, res.metadata())
	return res, nil
}

func (h *MicrosoftTeams) update(ctx context.Context, req *updateTeamsReq) (*teamsResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	item, err := h.service.Update(ctx, actor, req.ID, req.Body.Slug, req.Body.Description)
	if err != nil {
		return nil, err
	}
	res, err := teamsResponseFor(item)
	if err != nil {
		return nil, err
	}
	metadata := res.metadata()
	if req.Body.Slug != nil {
		metadata["newSlug"] = *req.Body.Slug
	}
	if req.Body.Description != nil {
		metadata["newDescription"] = *req.Body.Description
	}
	h.audit.RecordTeamsEvent(ctx, actor, audit.EventTypeMicrosoftTeamsWorkflowIntegrationUpdate, metadata)
	return res, nil
}

func (h *MicrosoftTeams) checkInstallation(ctx context.Context, req *teamsIDReq) (*teamsEmpty, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	item, err := h.service.CheckInstallationStatus(ctx, actor, req.ID)
	if err != nil {
		return nil, err
	}
	res, err := teamsResponseFor(item)
	if err != nil {
		return nil, err
	}
	h.audit.RecordTeamsEvent(ctx, actor, audit.EventTypeMicrosoftTeamsWorkflowIntegrationCheckInstallationStatus, map[string]any{"slug": res.Slug, "tenantId": res.TenantID})
	return nil, nil
}

func (h *MicrosoftTeams) teams(ctx context.Context, req *teamsChannelsReq) (*[]microsoftteams.Team, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	item, teams, err := h.service.GetTeams(ctx, actor, req.ID)
	if err != nil {
		return nil, err
	}
	res, err := teamsResponseFor(item)
	if err != nil {
		return nil, err
	}
	h.audit.RecordTeamsEvent(ctx, actor, audit.EventTypeMicrosoftTeamsWorkflowIntegrationGetTeams, res.metadata())
	return &teams, nil
}

func (h *MicrosoftTeams) message(ctx context.Context, req *teamsMessageReq) (*teamsEmpty, error) {
	var activity microsoftteams.Activity
	if len(req.Body) > 0 && req.Body[0] == '{' {
		if err := json.Unmarshal(req.Body, &activity); err != nil {
			return nil, errutil.BadRequest("Invalid Microsoft Teams activity")
		}
	}
	return nil, h.service.HandleBotMessage(ctx, route.Request(ctx).Header.Get("Authorization"), activity)
}
