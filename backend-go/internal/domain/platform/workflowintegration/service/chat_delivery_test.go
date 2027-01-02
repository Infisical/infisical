package service

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/clients/slack"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
)

type chatSlack struct {
	channels                   []string
	token, thread, user, email string
	refusal                    *slack.Refusal
	limits                     *slack.Limits
}

func (s *chatSlack) PostMessage(_ context.Context, token, channel, thread string, _ models.SlackMessage, limits *slack.Limits) (slack.PostedMessage, *slack.Refusal) {
	s.channels = append(s.channels, channel)
	s.token, s.thread, s.limits = token, thread, limits
	if channel == "bad" {
		return slack.PostedMessage{}, s.refusal
	}
	return slack.PostedMessage{ChannelID: channel, MessageID: "ts"}, nil
}

func (s *chatSlack) UpdateMessage(_ context.Context, token, channel, _ string, _ models.SlackMessage, limits *slack.Limits) *slack.Refusal {
	s.token, s.limits = token, limits
	s.channels = append(s.channels, channel)
	return s.refusal
}

func (s *chatSlack) LookupUserByEmail(_ context.Context, token, _ string, limits *slack.Limits) (string, *slack.Refusal) {
	s.token, s.limits = token, limits
	return s.user, s.refusal
}

func (s *chatSlack) FindUserEmail(_ context.Context, token, _ string, limits *slack.Limits) (string, *slack.Refusal) {
	s.token, s.limits = token, limits
	return s.email, s.refusal
}

func (s *chatSlack) OpenDirectMessage(_ context.Context, token, user string, limits *slack.Limits) (string, *slack.Refusal) {
	s.token, s.limits = token, limits
	return "dm-" + user, s.refusal
}

func (s *chatSlack) PostEphemeral(_ context.Context, token, channel, _, _ string, limits *slack.Limits) *slack.Refusal {
	s.token, s.limits = token, limits
	s.channels = append(s.channels, channel)
	return s.refusal
}

func (s *chatSlack) OpenModal(_ context.Context, token, _ string, _ map[string]any, limits *slack.Limits) (string, *slack.Refusal) {
	s.token, s.limits = token, limits
	return "view", s.refusal
}

func (s *chatSlack) UpdateModal(_ context.Context, token, _ string, _ map[string]any, limits *slack.Limits) *slack.Refusal {
	s.token, s.limits = token, limits
	return s.refusal
}

func TestChatDeliverySlackPostingAndUpdate(t *testing.T) {
	f := newSlackFixture()
	org := f.actor.OrgID.String()
	item := f.seedSlack(t, org, "slack", nil)
	api := &chatSlack{refusal: &slack.Refusal{Failure: models.ChatPostNotInChannel, ProviderError: "not_in_channel"}}
	service := NewChatDelivery(slog.New(slog.DiscardHandler), &ChatDeliveryDeps{Store: f.store, Keys: slackTestKeys{}, Messages: api})
	ref := IntegrationRef{OrgID: org, IntegrationID: item.ID()}
	message := models.NewSlackMessage(models.SlackMessage{Text: "alert"})
	limits := &slack.Limits{Retries: 1, Timeout: time.Second}
	input := PostChatInput{IntegrationRef: ref, Message: message, ChannelIDs: []string{"good", "bad", "another"}, Limits: limits}
	result, err := service.Post(t.Context(), input)
	require.NoError(t, err)
	require.False(t, result.IntegrationMissing)
	require.Equal(t, input.ChannelIDs, api.channels)
	require.Equal(t, "old token", api.token)
	require.Same(t, limits, api.limits)
	require.True(t, result.Channels[0].Delivered)
	require.Equal(t, api.refusal, result.Channels[1].Refusal)
	require.True(t, result.Channels[2].Delivered)
	update := UpdateChatInput{IntegrationRef: ref, Message: message, ChannelID: "good", MessageID: "ts"}
	updated, err := service.Update(t.Context(), update)
	require.NoError(t, err)
	require.Equal(t, api.refusal, updated.Refusal)
	api.refusal = nil
	updated, err = service.Update(t.Context(), update)
	require.NoError(t, err)
	require.True(t, updated.Updated)
	for _, wrong := range []PostChatInput{
		{IntegrationRef: IntegrationRef{OrgID: "other", IntegrationID: item.ID()}, Message: message},
		{IntegrationRef: IntegrationRef{OrgID: org, IntegrationID: "absent"}, Message: message},
		{IntegrationRef: ref, Message: models.NewMicrosoftTeamsMessage(nil)},
	} {
		missing, err := service.Post(t.Context(), wrong)
		require.NoError(t, err)
		require.True(t, missing.IntegrationMissing)
	}
	input.ChannelIDs = nil
	result, err = service.Post(t.Context(), input)
	require.NoError(t, err)
	require.Equal(t, []ChannelOutcome{}, result.Channels)
	broken := models.NewSlack(org, "broken", nil, models.SlackInstallation{EncryptedBotAccessToken: []byte("unreadable")})
	require.NoError(t, f.store.Create(t.Context(), broken))
	input.IntegrationID, input.ChannelIDs = broken.ID(), []string{"one", "two"}
	result, err = service.Post(t.Context(), input)
	require.NoError(t, err)
	require.Len(t, result.Channels, 2)
	require.Equal(t, &slack.Refusal{Failure: models.ChatPostOther, ProviderError: "Wrong org key"}, result.Channels[0].Refusal)
	update.IntegrationID = broken.ID()
	updated, err = service.Update(t.Context(), update)
	require.NoError(t, err)
	require.Equal(t, &slack.Refusal{Failure: models.ChatPostOther}, updated.Refusal)
	update.Message = models.NewMicrosoftTeamsMessage(nil)
	_, err = service.Update(t.Context(), update)
	require.ErrorContains(t, err, "Only a Slack message can be edited")
}

func TestChatDeliverySlackInteractive(t *testing.T) {
	f := newSlackFixture()
	org := f.actor.OrgID.String()
	ready := f.seedSlack(t, org, "ready", []string{"im:write", "users:read.email", "users:read"})
	old := f.seedSlack(t, org, "old", nil)
	api := &chatSlack{user: "U", email: "tara@example.org"}
	s := NewChatDelivery(slog.New(slog.DiscardHandler), &ChatDeliveryDeps{Store: f.store, Keys: slackTestKeys{}, Config: f.config, Messages: api, Users: api, Views: api})
	ref := IntegrationRef{OrgID: org, IntegrationID: ready.ID()}
	stale := IntegrationRef{OrgID: org, IntegrationID: old.ID()}
	readiness, err := s.SlackDirectMessageReadiness(t.Context(), ref)
	require.NoError(t, err)
	require.Equal(t, models.SlackReady, *readiness)
	readiness, err = s.SlackDirectMessageReadiness(t.Context(), stale)
	require.NoError(t, err)
	require.Equal(t, models.SlackInstanceNotConfigured, *readiness)
	f.config.credentials.SigningSecret = "configured"
	readiness, err = s.SlackDirectMessageReadiness(t.Context(), stale)
	require.NoError(t, err)
	require.Equal(t, models.SlackNeedsReconnect, *readiness)
	input := SlackDirectMessageInput{IntegrationRef: ref, Email: "tara@example.org", Message: models.NewSlackMessage(models.SlackMessage{Text: "alert"})}
	result, err := s.SendSlackDirectMessage(t.Context(), input)
	require.NoError(t, err)
	require.Equal(t, SlackDMSent, result.Status)
	require.Equal(t, "U", result.UserID)
	require.Equal(t, "dm-U", result.Message.ChannelID)
	require.Equal(t, &slack.Limits{Retries: 2, Timeout: 7 * time.Second}, api.limits)
	user, err := s.FindSlackUserByEmail(t.Context(), ref, input.Email, nil)
	require.NoError(t, err)
	require.Equal(t, SlackUserLookup{Status: SlackUserFound, UserID: "U"}, user)
	email, err := s.FindSlackUserEmail(t.Context(), ref, "U")
	require.NoError(t, err)
	require.Equal(t, SlackUserLookup{Status: SlackUserFound, Email: input.Email}, email)
	result, err = s.SendSlackDirectMessageToUser(t.Context(), SlackUserDirectMessageInput{IntegrationRef: ref, UserID: "U", ThreadMessageID: "thread", Message: input.Message})
	require.NoError(t, err)
	require.Equal(t, SlackDMSent, result.Status)
	require.Equal(t, "thread", api.thread)
	api.user = ""
	result, err = s.SendSlackDirectMessage(t.Context(), input)
	require.NoError(t, err)
	require.Equal(t, SlackNoUser, result.Status)
	input.IntegrationRef = stale
	result, err = s.SendSlackDirectMessage(t.Context(), input)
	require.NoError(t, err)
	require.Equal(t, SlackDMNeedsReconnect, result.Status)
	action, err := s.PostSlackEphemeral(t.Context(), ref, "C", "U", "private")
	require.NoError(t, err)
	require.Nil(t, action.Refusal)
	modal, err := s.OpenSlackModal(t.Context(), ref, "trigger", map[string]any{"type": "modal"})
	require.NoError(t, err)
	require.Equal(t, "view", modal.ViewID)
	api.refusal = &slack.Refusal{Failure: models.ChatPostAuthRejected, ProviderError: "token_revoked"}
	action, err = s.UpdateSlackModal(t.Context(), ref, "view", nil)
	require.NoError(t, err)
	require.Equal(t, api.refusal, action.Refusal)
	input.IntegrationRef = ref
	result, err = s.SendSlackDirectMessage(t.Context(), input)
	require.NoError(t, err)
	require.Equal(t, SlackDeliveryRefused, result.Status)
	ref.OrgID = "other"
	action, err = s.PostSlackEphemeral(t.Context(), ref, "C", "U", "private")
	require.NoError(t, err)
	require.True(t, action.IntegrationMissing)
}
