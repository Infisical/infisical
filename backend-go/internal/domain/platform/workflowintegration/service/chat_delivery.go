package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/clients/slack"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type ChatIntegrationStore interface {
	FindByID(context.Context, string, pgtx.ReadFrom) (*models.WorkflowIntegration, error)
}

type SlackMessageSender interface {
	PostMessage(context.Context, string, string, string, models.SlackMessage, *slack.Limits) (slack.PostedMessage, *slack.Refusal)
	UpdateMessage(context.Context, string, string, string, models.SlackMessage, *slack.Limits) *slack.Refusal
}

type SlackUsers interface {
	LookupUserByEmail(context.Context, string, string, *slack.Limits) (string, *slack.Refusal)
	FindUserEmail(context.Context, string, string, *slack.Limits) (string, *slack.Refusal)
	OpenDirectMessage(context.Context, string, string, *slack.Limits) (string, *slack.Refusal)
}

type SlackViews interface {
	PostEphemeral(context.Context, string, string, string, string, *slack.Limits) *slack.Refusal
	OpenModal(context.Context, string, string, map[string]any, *slack.Limits) (string, *slack.Refusal)
	UpdateModal(context.Context, string, string, map[string]any, *slack.Limits) *slack.Refusal
}

type ChatSlackConfig interface {
	SlackCredentials(context.Context) (slack.Credentials, error)
}

type TeamsDelivery interface {
	BotToken(context.Context, *models.WorkflowIntegration) (string, error)
	SendChannelCard(context.Context, string, string, string, map[string]any) *models.ChatPostRefusal
}

type ChatDeliveryDeps struct {
	Store    ChatIntegrationStore
	Keys     OrgTokenKeys
	Config   ChatSlackConfig
	Messages SlackMessageSender
	Users    SlackUsers
	Views    SlackViews
	Teams    TeamsDelivery
}

type ChatDelivery struct {
	deps   *ChatDeliveryDeps
	logger *slog.Logger
}

func NewChatDelivery(logger *slog.Logger, deps *ChatDeliveryDeps) *ChatDelivery {
	return &ChatDelivery{deps: deps, logger: logger}
}

type IntegrationRef struct {
	OrgID         string
	IntegrationID string
}

type PostChatInput struct {
	IntegrationRef
	Message    models.ChatMessage
	ChannelIDs []string
	TeamID     string
	Limits     *slack.Limits
}

type ChannelOutcome struct {
	ChannelID string
	Delivered bool
	Message   *slack.PostedMessage
	Refusal   *slack.Refusal
}

type ChatPostResult struct {
	IntegrationMissing bool
	Channels           []ChannelOutcome
}

type UpdateChatInput struct {
	IntegrationRef
	ChannelID string
	MessageID string
	Message   models.ChatMessage
	Limits    *slack.Limits
}

type ChatUpdateResult struct {
	IntegrationMissing bool
	Updated            bool
	Refusal            *slack.Refusal
}

func (s *ChatDelivery) find(ctx context.Context, ref IntegrationRef, provider models.Provider) (*models.WorkflowIntegration, error) {
	integration, err := s.deps.Store.FindByID(ctx, ref.IntegrationID, pgtx.Replica)
	if err != nil || integration == nil || !integration.BelongsTo(ref.OrgID, provider) {
		return nil, err
	}
	return integration, nil
}

func (s *ChatDelivery) slackToken(ctx context.Context, integration *models.WorkflowIntegration) (string, error) {
	cipher, err := s.deps.Keys.OrgTokenCipher(ctx, integration.OrgID())
	if err != nil {
		return "", err
	}
	installation, err := integration.SlackInstallation()
	if err != nil {
		return "", err
	}
	token, err := cipher.Decrypt(installation.EncryptedBotAccessToken)
	return string(token), err
}

func (s *ChatDelivery) Post(ctx context.Context, input PostChatInput) (ChatPostResult, error) {
	if input.Message.Provider() == "" {
		return ChatPostResult{IntegrationMissing: true}, nil
	}
	integration, err := s.find(ctx, input.IntegrationRef, input.Message.Provider())
	if err != nil || integration == nil {
		return ChatPostResult{IntegrationMissing: integration == nil && err == nil}, err
	}
	var token string
	message, isSlack := input.Message.Slack()
	if isSlack {
		token, err = s.slackToken(ctx, integration)
	} else {
		if input.TeamID == "" {
			return ChatPostResult{}, errutil.BadRequest("A Microsoft Teams message needs the team its channels are in")
		}
		token, err = s.deps.Teams.BotToken(ctx, integration)
	}
	result := ChatPostResult{Channels: make([]ChannelOutcome, 0, len(input.ChannelIDs))}
	if err != nil {
		s.logger.ErrorContext(ctx, "Unable to prepare chat delivery", "integrationId", integration.ID(), "provider", integration.Provider())
	}
	for _, channelID := range input.ChannelIDs {
		outcome := ChannelOutcome{ChannelID: channelID}
		switch {
		case err != nil:
			outcome.Refusal = &slack.Refusal{Failure: models.ChatPostOther, ProviderError: err.Error()}
		case isSlack:
			posted, refused := s.deps.Messages.PostMessage(ctx, token, channelID, "", message, input.Limits)
			outcome.Refusal = refused
			if refused == nil {
				outcome.Message = &posted
			}
		default:
			outcome.Refusal = s.deps.Teams.SendChannelCard(ctx, token, input.TeamID, channelID, input.Message.AdaptiveCard())
		}
		outcome.Delivered = outcome.Refusal == nil
		result.Channels = append(result.Channels, outcome)
	}
	return result, nil
}

func (s *ChatDelivery) Update(ctx context.Context, input UpdateChatInput) (ChatUpdateResult, error) {
	message, ok := input.Message.Slack()
	if !ok {
		return ChatUpdateResult{}, errutil.BadRequest("Only a Slack message can be edited after it is posted")
	}
	integration, err := s.find(ctx, input.IntegrationRef, models.ProviderSlack)
	if err != nil || integration == nil {
		return ChatUpdateResult{IntegrationMissing: integration == nil && err == nil}, err
	}
	token, err := s.slackToken(ctx, integration)
	if err != nil {
		s.logger.ErrorContext(ctx, "Unable to read the Slack bot token", "integrationId", integration.ID())
		// Token decryption failures are delivery outcomes so callers can retry the update.
		//nolint:nilerr
		return ChatUpdateResult{Refusal: &slack.Refusal{Failure: models.ChatPostOther}}, nil
	}
	refusal := s.deps.Messages.UpdateMessage(ctx, token, input.ChannelID, input.MessageID, message, input.Limits)
	return ChatUpdateResult{Updated: refusal == nil, Refusal: refusal}, nil
}

func (s *ChatDelivery) SlackDirectMessageReadiness(ctx context.Context, ref IntegrationRef) (*models.SlackReadiness, error) {
	integration, err := s.find(ctx, ref, models.ProviderSlack)
	if err != nil || integration == nil {
		return nil, err
	}
	installation, err := integration.SlackInstallation()
	if err != nil {
		return nil, err
	}
	if installation.CanSendDirectMessages() {
		return new(models.SlackReady), nil
	}
	credentials, err := s.deps.Config.SlackCredentials(ctx)
	if err != nil {
		return nil, err
	}
	if credentials.SigningSecret == "" {
		return new(models.SlackInstanceNotConfigured), nil
	}
	return new(models.SlackNeedsReconnect), nil
}

type SlackDeliveryStatus string

const (
	SlackIntegrationMissing SlackDeliveryStatus = "integration-missing"
	SlackDMNeedsReconnect   SlackDeliveryStatus = "needs-reconnect"
	SlackNoUser             SlackDeliveryStatus = "no-slack-user"
	SlackUserNotFound       SlackDeliveryStatus = "not-found"
	SlackUserFound          SlackDeliveryStatus = "found"
	SlackDeliveryRefused    SlackDeliveryStatus = "refused"
	SlackDMSent             SlackDeliveryStatus = "sent"
)

func interactiveLimits(limits *slack.Limits) *slack.Limits {
	if limits != nil {
		return limits
	}
	return &slack.Limits{Timeout: 7 * time.Second, Retries: 2}
}

type SlackUserLookup struct {
	Status  SlackDeliveryStatus
	UserID  string
	Email   string
	Refusal *slack.Refusal
}

func (s *ChatDelivery) FindSlackUserByEmail(ctx context.Context, ref IntegrationRef, email string, limits *slack.Limits) (SlackUserLookup, error) {
	token, missing, err := s.actionToken(ctx, ref)
	if err != nil {
		return SlackUserLookup{}, err
	}
	if missing {
		return SlackUserLookup{Status: SlackIntegrationMissing}, nil
	}
	user, refused := s.deps.Users.LookupUserByEmail(ctx, token, email, interactiveLimits(limits))
	if refused != nil {
		return SlackUserLookup{Status: SlackDeliveryRefused, Refusal: refused}, nil
	}
	if user == "" {
		return SlackUserLookup{Status: SlackUserNotFound}, nil
	}
	return SlackUserLookup{Status: SlackUserFound, UserID: user}, nil
}

func (s *ChatDelivery) FindSlackUserEmail(ctx context.Context, ref IntegrationRef, userID string) (SlackUserLookup, error) {
	token, missing, err := s.actionToken(ctx, ref)
	if err != nil {
		return SlackUserLookup{}, err
	}
	if missing {
		return SlackUserLookup{Status: SlackIntegrationMissing}, nil
	}
	email, refused := s.deps.Users.FindUserEmail(ctx, token, userID, interactiveLimits(nil))
	if refused != nil {
		return SlackUserLookup{Status: SlackDeliveryRefused, Refusal: refused}, nil
	}
	if email == "" {
		return SlackUserLookup{Status: SlackUserNotFound}, nil
	}
	return SlackUserLookup{Status: SlackUserFound, Email: email}, nil
}

type SlackDirectMessageInput struct {
	IntegrationRef
	Email   string
	Message models.ChatMessage
	Limits  *slack.Limits
}

type SlackUserDirectMessageInput struct {
	IntegrationRef
	UserID          string
	ThreadMessageID string
	Message         models.ChatMessage
}

type SlackDirectMessageResult struct {
	Status  SlackDeliveryStatus
	UserID  string
	Message *slack.PostedMessage
	Refusal *slack.Refusal
}

func (s *ChatDelivery) directToken(ctx context.Context, ref IntegrationRef, message models.ChatMessage) (string, SlackDeliveryStatus, error) {
	if message.Provider() != models.ProviderSlack {
		return "", "", errutil.BadRequest("Only a Slack message can be sent as a Slack direct message")
	}
	integration, err := s.find(ctx, ref, models.ProviderSlack)
	if err != nil {
		return "", "", err
	}
	if integration == nil {
		return "", SlackIntegrationMissing, nil
	}
	installation, err := integration.SlackInstallation()
	if err != nil {
		return "", "", err
	}
	if !installation.CanSendDirectMessages() {
		return "", SlackDMNeedsReconnect, nil
	}
	token, err := s.slackToken(ctx, integration)
	return token, "", err
}

func (s *ChatDelivery) SendSlackDirectMessage(ctx context.Context, input SlackDirectMessageInput) (SlackDirectMessageResult, error) {
	token, status, err := s.directToken(ctx, input.IntegrationRef, input.Message)
	if err != nil || status != "" {
		return SlackDirectMessageResult{Status: status}, err
	}
	limits := interactiveLimits(input.Limits)
	userID, refused := s.deps.Users.LookupUserByEmail(ctx, token, input.Email, limits)
	if refused != nil {
		return SlackDirectMessageResult{Status: SlackDeliveryRefused, Refusal: refused}, nil
	}
	if userID == "" {
		return SlackDirectMessageResult{Status: SlackNoUser}, nil
	}
	result := s.sendSlackDM(ctx, token, userID, "", input.Message, limits)
	if result.Status == SlackDMSent {
		result.UserID = userID
	}
	return result, nil
}

func (s *ChatDelivery) SendSlackDirectMessageToUser(ctx context.Context, input SlackUserDirectMessageInput) (SlackDirectMessageResult, error) {
	token, status, err := s.directToken(ctx, input.IntegrationRef, input.Message)
	if err != nil || status != "" {
		return SlackDirectMessageResult{Status: status}, err
	}
	return s.sendSlackDM(ctx, token, input.UserID, input.ThreadMessageID, input.Message, interactiveLimits(nil)), nil
}

func (s *ChatDelivery) sendSlackDM(ctx context.Context, token, userID, threadID string, chat models.ChatMessage, limits *slack.Limits) SlackDirectMessageResult {
	channel, refused := s.deps.Users.OpenDirectMessage(ctx, token, userID, limits)
	if refused != nil {
		return SlackDirectMessageResult{Status: SlackDeliveryRefused, Refusal: refused}
	}
	message, _ := chat.Slack()
	posted, refused := s.deps.Messages.PostMessage(ctx, token, channel, threadID, message, limits)
	if refused == nil && posted.MessageID == "" {
		refused = &slack.Refusal{Failure: models.ChatPostOther}
	}
	if refused != nil {
		return SlackDirectMessageResult{Status: SlackDeliveryRefused, Refusal: refused}
	}
	return SlackDirectMessageResult{Status: SlackDMSent, Message: &posted}
}

type SlackActionResult struct {
	IntegrationMissing bool
	Refusal            *slack.Refusal
	ViewID             string
}

func (s *ChatDelivery) actionToken(ctx context.Context, ref IntegrationRef) (token string, missing bool, err error) {
	integration, err := s.find(ctx, ref, models.ProviderSlack)
	if err != nil || integration == nil {
		return "", err == nil, err
	}
	token, err = s.slackToken(ctx, integration)
	return token, false, err
}

func (s *ChatDelivery) PostSlackEphemeral(ctx context.Context, ref IntegrationRef, channelID, userID, text string) (SlackActionResult, error) {
	token, missing, err := s.actionToken(ctx, ref)
	if err != nil || missing {
		return SlackActionResult{IntegrationMissing: missing}, err
	}
	return SlackActionResult{Refusal: s.deps.Views.PostEphemeral(ctx, token, channelID, userID, text, interactiveLimits(nil))}, nil
}

func (s *ChatDelivery) OpenSlackModal(ctx context.Context, ref IntegrationRef, triggerID string, view map[string]any) (SlackActionResult, error) {
	token, missing, err := s.actionToken(ctx, ref)
	if err != nil || missing {
		return SlackActionResult{IntegrationMissing: missing}, err
	}
	id, refusal := s.deps.Views.OpenModal(ctx, token, triggerID, view, interactiveLimits(nil))
	return SlackActionResult{Refusal: refusal, ViewID: id}, nil
}

func (s *ChatDelivery) UpdateSlackModal(ctx context.Context, ref IntegrationRef, viewID string, view map[string]any) (SlackActionResult, error) {
	token, missing, err := s.actionToken(ctx, ref)
	if err != nil || missing {
		return SlackActionResult{IntegrationMissing: missing}, err
	}
	return SlackActionResult{Refusal: s.deps.Views.UpdateModal(ctx, token, viewID, view, interactiveLimits(nil))}, nil
}
