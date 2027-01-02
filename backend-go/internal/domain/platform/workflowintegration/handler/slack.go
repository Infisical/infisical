package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type SlackAudit interface {
	RecordSlackEvent(context.Context, *auth.Identity, audit.EventType, any)
}

type SlackCallbacks interface {
	IsSignatureValid(context.Context, []byte, string, string) (bool, error)
	Acknowledge(context.Context, string) (json.RawMessage, error)
	AcknowledgeCommand(context.Context, string) (*service.SlackCommandResponse, error)
}

type Slack struct {
	integration *service.SlackIntegration
	callbacks   SlackCallbacks
	audit       SlackAudit
}

func NewSlack(integration *service.SlackIntegration, callbacks SlackCallbacks, audit SlackAudit) *Slack {
	return &Slack{integration: integration, callbacks: callbacks, audit: audit}
}

type slackResponse struct {
	ID                     string                `json:"id"`
	Description            *string               `json:"description"`
	Slug                   string                `json:"slug"`
	Integration            models.Provider       `json:"integration"`
	TeamName               string                `json:"teamName"`
	SlashCommandsEnabled   bool                  `json:"slashCommandsEnabled"`
	SlashCommandsReadiness models.SlackReadiness `json:"slashCommandsReadiness"`
}

func slackResponseFor(integration *models.WorkflowIntegration, readiness map[string]models.SlackReadiness) (slackResponse, error) {
	installation, err := integration.SlackInstallation()
	if err != nil {
		return slackResponse{}, err
	}
	state := readiness[integration.ID()]
	if state == "" {
		state = models.SlackInstanceNotConfigured
	}
	return slackResponse{
		ID: integration.ID(), Description: integration.Description(), Slug: integration.Slug(),
		Integration: integration.Provider(), TeamName: installation.TeamName,
		SlashCommandsEnabled: installation.SlashCommandsEnabled, SlashCommandsReadiness: state,
	}, nil
}

func (h *Slack) respond(ctx context.Context, integration *models.WorkflowIntegration) (*slackResponse, error) {
	readiness, err := h.integration.SlashCommandsReadiness(ctx, []*models.WorkflowIntegration{integration})
	if err != nil {
		return nil, err
	}
	res, err := slackResponseFor(integration, readiness)
	return &res, err
}

type slackInstallReq struct {
	Slug        string  `query:"slug"`
	Description *string `query:"description" validate:"omitempty,max=255"`
}

type slackReinstallReq struct {
	ID       string `query:"id" validate:"required,uuid"`
	ReturnTo string `query:"returnTo" validate:"max=1024"`
}

type slackIDReq struct {
	ID string `path:"id" validate:"required,uuid"`
}

type slackUpdateReq struct {
	ID   string `path:"id" validate:"required,uuid"`
	Body struct {
		Slug                 *string `json:"slug,omitempty"`
		Description          *string `json:"description,omitempty" validate:"omitempty,max=255"`
		SlashCommandsEnabled *bool   `json:"slashCommandsEnabled,omitempty"`
	}
}

type slackOAuthReq struct {
	Code  string `query:"code" validate:"max=1024"`
	State string `query:"state" validate:"max=4096"`
	Error string `query:"error" validate:"max=256"`
}

type slackRedirect struct {
	location         string
	clearStateCookie bool
}

func (s slackRedirect) Respond(w http.ResponseWriter, _ *http.Request) error {
	if s.clearStateCookie {
		w.Header().Set("Set-Cookie", "slack-app-oauth-state=deleted; Secure; HttpOnly; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT")
	}
	w.Header().Set("Location", s.location)
	w.WriteHeader(http.StatusFound)
	return nil
}

var slackSlug = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

func validateSlackSlug(slug *string) error {
	*slug = strings.TrimSpace(*slug)
	switch {
	case *slug == "":
		return errutil.Invalid("Slug field must be at least 1 lowercase character", "slug")
	case len(utf16.Encode([]rune(*slug))) > 64:
		return errutil.Invalid("Slug field must be at most 64 lowercase characters", "slug")
	case !slackSlug.MatchString(*slug):
		return errutil.Invalid("Slug field can only contain lowercase letters, numbers, and hyphens", "slug")
	}
	return nil
}

func (h *Slack) Register(r *route.Router) {
	writeAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	readAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	route.Register(r, route.Route[slackInstallReq, string]{
		Method: http.MethodGet, Path: "/install", OperationID: "getSlackInstallUrl", RateLimit: route.ReadLimit, Auth: writeAuth,
		Validate: func(_ context.Context, req *slackInstallReq) error { return validateSlackSlug(&req.Slug) },
		Handler:  h.install,
	})
	route.Register(r, route.Route[slackReinstallReq, string]{
		Method: http.MethodGet, Path: "/reinstall", OperationID: "getSlackReinstallUrl", RateLimit: route.ReadLimit, Auth: writeAuth,
		Handler: h.reinstall,
	})
	route.Register(r, route.Route[route.Empty, []slackResponse]{
		Method: http.MethodGet, Path: "/", OperationID: "listSlackIntegrations", RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: h.list,
	})
	route.Register(r, route.Route[slackIDReq, slackResponse]{
		Method: http.MethodDelete, Path: "/{id}", OperationID: "deleteSlackIntegration", RateLimit: route.WriteLimit, Auth: writeAuth,
		Handler: h.delete,
	})
	route.Register(r, route.Route[slackIDReq, slackResponse]{
		Method: http.MethodGet, Path: "/{id}", OperationID: "getSlackIntegration", RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: h.get,
	})
	route.Register(r, route.Route[slackIDReq, []slackChannel]{
		Method: http.MethodGet, Path: "/{id}/channels", OperationID: "listSlackIntegrationChannels", RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: h.channels,
	})
	route.Register(r, route.Route[slackUpdateReq, slackResponse]{
		Method: http.MethodPatch, Path: "/{id}", OperationID: "updateSlackIntegration", RateLimit: route.WriteLimit, Auth: writeAuth,
		Validate: func(_ context.Context, req *slackUpdateReq) error {
			if req.Body.Slug != nil {
				return validateSlackSlug(req.Body.Slug)
			}
			return nil
		},
		Handler: h.update,
	})
	route.Register(r, route.Route[slackOAuthReq, slackRedirect]{
		Method: http.MethodGet, Path: "/oauth_redirect", OperationID: "handleSlackOAuthCallback", RateLimit: route.ReadLimit,
		Status: http.StatusFound, Handler: h.oauth,
	})
	route.Register(r, route.Route[slackSignedReq, slackCallbackResponse]{
		Method: http.MethodPost, Path: "/interactions", OperationID: "receiveSlackInteraction", Hidden: true,
		RateLimit: ratelimit.SlackInteractionLimit, Handler: h.interactions,
	})
	route.Register(r, route.Route[slackSignedReq, slackCallbackResponse]{
		Method: http.MethodPost, Path: "/commands", OperationID: "receiveSlackCommand", Hidden: true,
		RateLimit: ratelimit.SlackInteractionLimit, Handler: h.commands,
	})
}

func (h *Slack) install(ctx context.Context, req *slackInstallReq) (*string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	url, err := h.integration.GetInstallURL(ctx, actor, req.Slug, req.Description)
	if err != nil {
		return nil, err
	}
	h.audit.RecordSlackEvent(ctx, actor, audit.EventTypeAttemptCreateSlackIntegration,
		audit.AttemptCreateSlackIntegrationEventMetadata{Slug: req.Slug, Description: req.Description})
	return &url, nil
}

func (h *Slack) reinstall(ctx context.Context, req *slackReinstallReq) (*string, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	url, integration, err := h.integration.GetReinstallURL(ctx, actor, req.ID, req.ReturnTo)
	if err != nil {
		return nil, err
	}
	h.audit.RecordSlackEvent(ctx, actor, audit.EventTypeAttemptReinstallSlackIntegration,
		audit.AttemptReinstallSlackIntegrationEventMetadata{ID: integration.ID(), Slug: integration.Slug()})
	return &url, nil
}

func (h *Slack) list(ctx context.Context, _ *route.Empty) (*[]slackResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	integrations, err := h.integration.List(ctx, actor)
	if err != nil {
		return nil, err
	}
	readiness, err := h.integration.SlashCommandsReadiness(ctx, integrations)
	if err != nil {
		return nil, err
	}
	response := make([]slackResponse, 0, len(integrations))
	for _, integration := range integrations {
		item, err := slackResponseFor(integration, readiness)
		if err != nil {
			return nil, err
		}
		response = append(response, item)
	}
	return &response, nil
}

func (h *Slack) delete(ctx context.Context, req *slackIDReq) (*slackResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	integration, err := h.integration.Delete(ctx, actor, req.ID)
	if err != nil {
		return nil, err
	}
	h.audit.RecordSlackEvent(ctx, actor, audit.EventTypeDeleteSlackIntegration,
		audit.DeleteSlackIntegrationEventMetadata{ID: integration.ID(), Slug: integration.Slug()})
	return h.respond(ctx, integration)
}

func (h *Slack) get(ctx context.Context, req *slackIDReq) (*slackResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	integration, err := h.integration.GetByID(ctx, actor, req.ID)
	if err != nil {
		return nil, err
	}
	h.audit.RecordSlackEvent(ctx, actor, audit.EventTypeGetSlackIntegration,
		audit.GetSlackIntegrationEventMetadata{ID: integration.ID(), Slug: integration.Slug()})
	return h.respond(ctx, integration)
}

type slackChannel struct {
	Name       string `json:"name"`
	ID         string `json:"id"`
	IsArchived bool   `json:"isArchived"`
}

func (h *Slack) channels(ctx context.Context, req *slackIDReq) (*[]slackChannel, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	channels, err := h.integration.ListChannels(ctx, actor, req.ID)
	if err != nil {
		return nil, err
	}
	response := make([]slackChannel, 0, len(channels))
	for _, channel := range channels {
		response = append(response, slackChannel{Name: channel.Name, ID: channel.ID, IsArchived: channel.IsArchived})
	}
	return &response, nil
}

func (h *Slack) update(ctx context.Context, req *slackUpdateReq) (*slackResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	integration, err := h.integration.Update(ctx, actor, req.ID, service.SlackUpdate(req.Body))
	if err != nil {
		return nil, err
	}
	metadata := map[string]any{"id": integration.ID(), "slug": integration.Slug(), "description": integration.Description()}
	if req.Body.SlashCommandsEnabled != nil {
		metadata["slashCommandsEnabled"] = *req.Body.SlashCommandsEnabled
	}
	h.audit.RecordSlackEvent(ctx, actor, audit.EventTypeUpdateSlackIntegration, metadata)
	return h.respond(ctx, integration)
}

func (h *Slack) oauth(ctx context.Context, req *slackOAuthReq) (*slackRedirect, error) {
	url, err := h.integration.HandleOAuthCallback(ctx, req.Code, req.State, req.Error)
	return &slackRedirect{location: url, clearStateCookie: req.Error != "access_denied" && req.Code != "" && req.State != ""}, err
}

type slackSignedReq struct {
	Timestamp string `header:"X-Slack-Request-Timestamp" validate:"max=32"`
	Signature string `header:"X-Slack-Signature" validate:"max=128"`
}

type slackCallbackResponse struct {
	status int
	json   json.RawMessage
}

func (s slackCallbackResponse) Respond(w http.ResponseWriter, _ *http.Request) error {
	if len(s.json) != 0 {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(s.status)
		_, err := w.Write(s.json)
		return err
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(s.status)
	return nil
}

func (h *Slack) signedBody(ctx context.Context, req *slackSignedReq, max int64) ([]byte, bool, error) {
	request := route.Request(ctx)
	media, _, _ := mime.ParseMediaType(request.Header.Get("Content-Type"))
	reader := http.MaxBytesReader(route.ResponseWriter(ctx), request.Body, route.DefaultMaxBodyBytes)
	body, err := io.ReadAll(reader)
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return nil, false, &errutil.Error{Status: http.StatusRequestEntityTooLarge, Name: "PayloadTooLargeError", Message: "Request body is too large"}
		}
		return nil, false, err
	}
	switch media {
	case "application/x-www-form-urlencoded", "text/plain":
	case "application/json":
		var decoded *string
		if err := json.Unmarshal(body, &decoded); err != nil || decoded == nil {
			return nil, false, errutil.Invalid("Expected string", "body")
		}
		body = []byte(*decoded)
	case "":
		if len(body) == 0 {
			return nil, false, errutil.Invalid("Required", "body")
		}
		fallthrough
	default:
		return nil, false, &errutil.Error{Status: http.StatusUnsupportedMediaType, Name: "UnsupportedMediaTypeError", Message: "Unsupported Media Type"}
	}
	if int64(len(utf16.Encode([]rune(string(body))))) > max {
		return nil, false, errutil.Invalid("String must contain at most "+strconv.FormatInt(max, 10)+" character(s)", "body")
	}
	valid, err := h.callbacks.IsSignatureValid(ctx, body, req.Timestamp, req.Signature)
	return body, valid, err
}

func (h *Slack) interactions(ctx context.Context, req *slackSignedReq) (*slackCallbackResponse, error) {
	body, valid, err := h.signedBody(ctx, req, 64*1024)
	if err != nil {
		return nil, err
	}
	if !valid {
		return nil, errutil.Unauthorized("Slack request signature is missing, expired or invalid")
	}
	response, err := h.callbacks.Acknowledge(ctx, string(body))
	return &slackCallbackResponse{status: http.StatusOK, json: response}, err
}

func (h *Slack) commands(ctx context.Context, req *slackSignedReq) (*slackCallbackResponse, error) {
	body, valid, err := h.signedBody(ctx, req, 16*1024)
	if err != nil {
		return nil, err
	}
	if !valid {
		return &slackCallbackResponse{status: http.StatusUnauthorized}, nil
	}
	response, err := h.callbacks.AcknowledgeCommand(ctx, string(body))
	if err != nil || response == nil {
		return &slackCallbackResponse{status: http.StatusOK}, err
	}
	raw, err := json.Marshal(struct {
		ResponseType string `json:"response_type"`
		Text         string `json:"text"`
	}{ResponseType: "ephemeral", Text: response.Text})
	return &slackCallbackResponse{status: http.StatusOK, json: raw}, err
}
