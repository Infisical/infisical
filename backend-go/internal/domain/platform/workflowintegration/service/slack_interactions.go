package service

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/clients/slack"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
)

const slackSignatureMaxAge = 5 * time.Minute

type SlackInteractionHandler struct {
	Prefix            string
	ImmediateResponse func(context.Context, string) (json.RawMessage, error)
	Handle            func(context.Context, string) error
}

type SlackCommandHandler struct {
	Subcommand  string
	Description string
	Handle      func(context.Context, SlackCommandInvocation) error
}

type SlackCommandIntegration struct {
	OrgID         string
	IntegrationID string
}

type SlackCommandInvocation struct {
	Integrations []SlackCommandIntegration
	SlackUserID  string
	TriggerID    string
}

type SlackCommandResponse struct {
	Text string
}

type SlackCallbackConfig interface {
	SlackCredentials(context.Context) (slack.Credentials, error)
	SlackCommandsEnabled(context.Context) (bool, error)
}

type SlackCommandStore interface {
	ListSlackWithSlashCommandsByTeamID(context.Context, string) ([]*models.WorkflowIntegration, error)
}

type SlackInteractionDeps struct {
	Config SlackCallbackConfig
	Store  SlackCommandStore
	Now    func() time.Time
}

type SlackInteractions struct {
	deps     *SlackInteractionDeps
	logger   *slog.Logger
	ctx      context.Context
	cancel   context.CancelFunc
	mu       sync.Mutex
	handlers []SlackInteractionHandler
	commands []SlackCommandHandler
	workers  sync.WaitGroup
}

func NewSlackInteractions(ctx context.Context, logger *slog.Logger, deps *SlackInteractionDeps) *SlackInteractions {
	ctx, cancel := context.WithCancel(ctx)
	return &SlackInteractions{deps: deps, logger: logger, ctx: ctx, cancel: cancel}
}

func (s *SlackInteractions) Stop() {
	s.mu.Lock()
	s.cancel()
	s.mu.Unlock()
	s.workers.Wait()
}

func (s *SlackInteractions) RegisterHandler(handler SlackInteractionHandler) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, registered := range s.handlers {
		if strings.HasPrefix(registered.Prefix, handler.Prefix) || strings.HasPrefix(handler.Prefix, registered.Prefix) {
			return fmt.Errorf("a Slack interaction handler for the prefix '%s' is already registered", registered.Prefix)
		}
	}
	s.handlers = append(s.handlers, handler)
	return nil
}

func (s *SlackInteractions) RegisterCommand(handler SlackCommandHandler) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, registered := range s.commands {
		if strings.EqualFold(registered.Subcommand, handler.Subcommand) {
			return fmt.Errorf("the Slack subcommand '%s' is already registered", strings.ToLower(handler.Subcommand))
		}
	}
	s.commands = append(s.commands, handler)
	return nil
}

func (s *SlackInteractions) IsSignatureValid(ctx context.Context, body []byte, timestamp, signature string) (bool, error) {
	credentials, err := s.deps.Config.SlackCredentials(ctx)
	if err != nil || credentials.SigningSecret == "" || timestamp == "" || signature == "" {
		return false, err
	}
	sentAt, err := strconv.ParseInt(timestamp, 10, 64)
	if err != nil {
		return false, nil //nolint:nilerr // Non-numeric timestamps fail signature validation.
	}
	age := s.deps.Now().Sub(time.Unix(sentAt, 0))
	if age > slackSignatureMaxAge || age < -slackSignatureMaxAge {
		return false, nil
	}
	mac := hmac.New(sha256.New, []byte(credentials.SigningSecret))
	mac.Write([]byte("v0:" + timestamp + ":"))
	mac.Write(body)
	expected := "v0=" + hex.EncodeToString(mac.Sum(nil))
	return hmac.Equal([]byte(expected), []byte(signature)), nil
}

func slackInteractionKey(body string) string {
	form, _ := url.ParseQuery(body)
	var payload struct {
		Type    string `json:"type"`
		Actions []struct {
			ID *string `json:"action_id"`
		} `json:"actions"`
		ActionID *string `json:"action_id"`
		View     struct {
			CallbackID *string `json:"callback_id"`
		} `json:"view"`
	}
	if err := json.Unmarshal([]byte(form.Get("payload")), &payload); err != nil {
		return ""
	}
	switch payload.Type {
	case "block_actions":
		if len(payload.Actions) == 0 || len(payload.Actions) > 10 {
			return ""
		}
		for _, action := range payload.Actions {
			if !validSlackKey(action.ID) {
				return ""
			}
		}
		return *payload.Actions[0].ID
	case "block_suggestion":
		if validSlackKey(payload.ActionID) {
			return *payload.ActionID
		}
	case "view_submission", "view_closed":
		if validSlackKey(payload.View.CallbackID) {
			return *payload.View.CallbackID
		}
	}
	return ""
}

func validSlackKey(value *string) bool {
	return value != nil && slackStringLength(*value) <= 255
}

func slackStringLength(value string) int {
	n := 0
	for _, r := range value {
		n += utf16.RuneLen(r)
	}
	return n
}

func (s *SlackInteractions) background(work func(context.Context) error, name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx.Err() != nil {
		return
	}
	s.workers.Go(func() {
		if err := work(s.ctx); err != nil {
			s.logger.ErrorContext(s.ctx, name, "error", err)
		}
	})
}

func (s *SlackInteractions) findHandler(key string) *SlackInteractionHandler {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, handler := range s.handlers {
		if strings.HasPrefix(key, handler.Prefix) {
			return &handler
		}
	}
	return nil
}

func (s *SlackInteractions) Acknowledge(ctx context.Context, form string) (json.RawMessage, error) {
	key := slackInteractionKey(form)
	if key == "" {
		return nil, nil
	}
	handler := s.findHandler(key)
	if handler == nil {
		return nil, nil
	}
	if handler.ImmediateResponse != nil {
		response, err := handler.ImmediateResponse(ctx, form)
		if err != nil || len(response) != 0 {
			return response, err
		}
	}
	s.background(func(ctx context.Context) error { return handler.Handle(ctx, form) }, "Failed to handle a Slack interaction")
	return nil, nil
}

type commandForm struct {
	command, text, teamID, userID, triggerID, appID string
}

func parseCommandForm(body string) (commandForm, bool) {
	form, _ := url.ParseQuery(body)
	last := func(key string) string {
		if values := form[key]; len(values) > 0 {
			return values[len(values)-1]
		}
		return ""
	}
	var c commandForm
	for _, field := range []struct {
		key      string
		value    *string
		min, max int
	}{
		{"command", &c.command, 1, 64},
		{"text", &c.text, 0, 4000},
		{"team_id", &c.teamID, 1, 64},
		{"user_id", &c.userID, 1, 64},
		{"trigger_id", &c.triggerID, 1, 256},
		{"api_app_id", &c.appID, 0, 64},
	} {
		*field.value = last(field.key)
		if n := slackStringLength(*field.value); n < field.min || n > field.max {
			return commandForm{}, false
		}
	}
	return c, true
}

func (s *SlackInteractions) findCommand(command, text string) (*SlackCommandHandler, string) {
	words := strings.Fields(text)
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(words) > 0 {
		for _, handler := range s.commands {
			if strings.EqualFold(handler.Subcommand, words[0]) {
				return &handler, ""
			}
		}
	}
	if len(s.commands) == 0 {
		return nil, command + " has no commands yet."
	}
	lines := []string{"*Infisical commands*"}
	for _, handler := range s.commands {
		lines = append(lines, fmt.Sprintf("• `%s %s`: %s", command, handler.Subcommand, handler.Description))
	}
	return nil, strings.Join(lines, "\n")
}

func (s *SlackInteractions) AcknowledgeCommand(ctx context.Context, body string) (*SlackCommandResponse, error) {
	form, ok := parseCommandForm(body)
	if !ok {
		return nil, nil
	}
	enabled, err := s.deps.Config.SlackCommandsEnabled(ctx)
	if err != nil {
		return nil, err
	}
	if !enabled {
		return &SlackCommandResponse{Text: form.command + " isn't turned on for this Infisical instance. An Infisical instance admin can turn on Slash Commands under Server Console > Integrations > Slack."}, nil
	}
	handler, help := s.findCommand(form.command, form.text)
	if handler == nil {
		return &SlackCommandResponse{Text: help}, nil
	}
	integrations, err := s.deps.Store.ListSlackWithSlashCommandsByTeamID(ctx, form.teamID)
	if err != nil {
		return nil, err
	}
	answers := false
	seen := make(map[string]bool)
	invocation := SlackCommandInvocation{SlackUserID: form.userID, TriggerID: form.triggerID}
	for _, integration := range integrations {
		if !integration.IsInstalled() {
			continue
		}
		installation, err := integration.SlackInstallation()
		if err != nil {
			return nil, err
		}
		if form.appID != "" && installation.SlackAppID != form.appID {
			continue
		}
		answers = true
		orgID := integration.OrgID()
		if !seen[orgID] && installation.CanReceiveCommands() {
			seen[orgID] = true
			invocation.Integrations = append(invocation.Integrations, SlackCommandIntegration{OrgID: orgID, IntegrationID: integration.ID()})
		}
	}
	if !answers {
		return &SlackCommandResponse{Text: form.command + " isn't turned on for this Slack workspace. An Infisical organization admin can turn on Slash Commands for the Slack integration under Integrations > Workflow Integrations."}, nil
	}
	if len(invocation.Integrations) == 0 {
		return &SlackCommandResponse{Text: form.command + " needs the Slack integration to be reconnected. Ask an Infisical organization admin to reconnect it under Integrations > Workflow Integrations."}, nil
	}
	s.background(func(ctx context.Context) error {
		return handler.Handle(ctx, invocation)
	}, "Failed to handle a Slack command")
	return nil, nil
}
