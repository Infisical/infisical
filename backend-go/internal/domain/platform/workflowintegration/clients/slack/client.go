package slack

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/platform/egress"
)

const (
	maxChannelPages = 50
	channelTimeout  = 10 * time.Second
)

type Client struct {
	http        *http.Client
	apiURL      string
	stateSecret []byte
	logger      *slog.Logger
	now         func() time.Time
}

func New(policy egress.Policy, stateSecret string, logger *slog.Logger) *Client {
	return &Client{http: policy.HTTPClient(30 * time.Second), apiURL: "https://slack.com/api/", stateSecret: []byte(stateSecret), logger: logger, now: time.Now}
}

type Channel struct {
	ID         string
	Name       string
	IsArchived bool
}

type Limits struct {
	Timeout time.Duration
	Retries int
}

type Refusal struct {
	Failure       models.ChatPostFailure
	ProviderError string
}

type apiError struct {
	failure    models.ChatPostFailure
	code       string
	retryAfter time.Duration
}

func (e *apiError) Error() string {
	if e.code != "" {
		return "Slack API: " + e.code
	}
	return "Slack API: " + string(e.failure)
}

func refusal(err error) *Refusal {
	if err == nil {
		return nil
	}
	var slackErr *apiError
	if errors.As(err, &slackErr) {
		return &Refusal{Failure: slackErr.failure, ProviderError: slackErr.code}
	}
	return &Refusal{Failure: models.ChatPostOther}
}

func platformError(code string) *apiError {
	failure := models.ChatPostOther
	switch code {
	case "not_in_channel":
		failure = models.ChatPostNotInChannel
	case "channel_not_found":
		failure = models.ChatPostChannelNotFound
	case "is_archived":
		failure = models.ChatPostArchived
	case "invalid_auth", "not_authed", "token_revoked", "account_inactive", "token_expired":
		failure = models.ChatPostAuthRejected
	}
	return &apiError{failure: failure, code: code}
}

func (c *Client) call(ctx context.Context, method, token string, form url.Values, response any, limits *Limits) error {
	rejectRateLimit := limits != nil
	if limits == nil {
		limits = &Limits{Timeout: 30 * time.Minute, Retries: 10}
	}
	ctx, cancel := context.WithTimeout(ctx, limits.Timeout)
	defer cancel()
	for attempt := 0; ; attempt++ {
		err, retry := c.request(ctx, method, token, form, response)
		var slackErr *apiError
		if !rejectRateLimit && errors.As(err, &slackErr) && slackErr.retryAfter > 0 && attempt < limits.Retries {
			timer := time.NewTimer(slackErr.retryAfter)
			select {
			case <-ctx.Done():
				timer.Stop()
				return err
			case <-timer.C:
				continue
			}
		}
		if !retry || attempt >= limits.Retries || ctx.Err() != nil {
			return err
		}
	}
}

func (c *Client) request(ctx context.Context, method, token string, form url.Values, response any) (error, bool) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.apiURL+method, strings.NewReader(form.Encode()))
	if err != nil {
		return err, false
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return &apiError{failure: models.ChatPostUnreachable}, true
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusTooManyRequests:
		return &apiError{failure: models.ChatPostRateLimited, retryAfter: parseRetryAfter(resp.Header.Get("Retry-After"))}, false
	case resp.StatusCode >= http.StatusInternalServerError:
		return fmt.Errorf("Slack API returned HTTP %d", resp.StatusCode), true
	case resp.StatusCode != http.StatusOK:
		return fmt.Errorf("Slack API returned HTTP %d", resp.StatusCode), false
	}
	var raw json.RawMessage
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil {
		return fmt.Errorf("decode Slack API response: %w", err), false
	}
	var result struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return err, false
	}
	if !result.OK {
		return platformError(result.Error), false
	}
	if response == nil {
		return nil, false
	}
	return json.Unmarshal(raw, response), false
}

func (c *Client) ListChannels(ctx context.Context, token string) ([]Channel, error) {
	channels := []Channel{}
	form := url.Values{"limit": {"1000"}, "types": {"public_channel,private_channel"}}
	for range maxChannelPages {
		var response struct {
			Channels []struct {
				ID       string `json:"id"`
				Name     string `json:"name_normalized"`
				Archived bool   `json:"is_archived"`
			} `json:"channels"`
			Metadata struct {
				Cursor string `json:"next_cursor"`
			} `json:"response_metadata"`
		}
		if err := c.call(ctx, "conversations.list", token, form, &response, &Limits{Timeout: channelTimeout, Retries: 2}); err != nil {
			return nil, err
		}
		for _, channel := range response.Channels {
			channels = append(channels, Channel{ID: channel.ID, Name: channel.Name, IsArchived: channel.Archived})
		}
		if response.Metadata.Cursor == "" {
			return channels, nil
		}
		form.Set("cursor", response.Metadata.Cursor)
	}
	c.logger.WarnContext(ctx, "Slack channel listing reached page limit", "pages", maxChannelPages, "channels", len(channels))
	return channels, nil
}

type member struct {
	ID                 string `json:"id"`
	Deleted            bool   `json:"deleted"`
	Bot                bool   `json:"is_bot"`
	Guest              bool   `json:"is_restricted"`
	SingleChannelGuest bool   `json:"is_ultra_restricted"`
	Confirmed          bool   `json:"is_email_confirmed"`
	Profile            struct {
		Email string `json:"email"`
	} `json:"profile"`
}

func (m member) verified() bool {
	return m.ID != "" && m.Confirmed && !m.Deleted && !m.Bot && !m.Guest && !m.SingleChannelGuest
}

func (c *Client) findUser(ctx context.Context, method, token string, form url.Values, missingCode string, limits *Limits) (member, *Refusal) {
	var response struct {
		User member `json:"user"`
	}
	if refused := refusal(c.call(ctx, method, token, form, &response, limits)); refused != nil {
		if refused.ProviderError == missingCode {
			return member{}, nil
		}
		return member{}, refused
	}
	if !response.User.verified() {
		return member{}, nil
	}
	return response.User, nil
}

func (c *Client) LookupUserByEmail(ctx context.Context, token, email string, limits *Limits) (string, *Refusal) {
	user, refused := c.findUser(ctx, "users.lookupByEmail", token, url.Values{"email": {email}}, "users_not_found", limits)
	return user.ID, refused
}

func (c *Client) FindUserEmail(ctx context.Context, token, userID string, limits *Limits) (string, *Refusal) {
	user, refused := c.findUser(ctx, "users.info", token, url.Values{"user": {userID}}, "user_not_found", limits)
	return user.Profile.Email, refused
}

type Message struct {
	Text        string
	Blocks      []any
	Attachments []any
}

func (m Message) write(form url.Values) error {
	form.Set("text", m.Text)
	for key, value := range map[string][]any{"blocks": m.Blocks, "attachments": m.Attachments} {
		if value != nil {
			if err := setJSON(form, key, value); err != nil {
				return err
			}
		}
	}
	return nil
}

func setJSON(form url.Values, key string, value any) error {
	body, err := json.Marshal(value)
	if err != nil {
		return err
	}
	form.Set(key, string(body))
	return nil
}

type PostedMessage struct {
	ChannelID string `json:"channel"`
	MessageID string `json:"ts"`
}

func (c *Client) PostMessage(ctx context.Context, token, channelID, threadID string, message Message, limits *Limits) (PostedMessage, *Refusal) {
	form := url.Values{"channel": {channelID}}
	if threadID != "" {
		form.Set("thread_ts", threadID)
	}
	if err := message.write(form); err != nil {
		return PostedMessage{}, refusal(err)
	}
	var posted PostedMessage
	if refused := refusal(c.call(ctx, "chat.postMessage", token, form, &posted, limits)); refused != nil {
		return PostedMessage{}, refused
	}
	if posted.ChannelID == "" {
		posted.ChannelID = channelID
	}
	return posted, nil
}

func (c *Client) UpdateMessage(ctx context.Context, token, channelID, messageID string, message Message, limits *Limits) *Refusal {
	form := url.Values{"channel": {channelID}, "ts": {messageID}}
	if err := message.write(form); err != nil {
		return refusal(err)
	}
	return refusal(c.call(ctx, "chat.update", token, form, nil, limits))
}

func (c *Client) OpenDirectMessage(ctx context.Context, token, userID string, limits *Limits) (string, *Refusal) {
	var response struct {
		Channel struct {
			ID string `json:"id"`
		} `json:"channel"`
	}
	if refused := refusal(c.call(ctx, "conversations.open", token, url.Values{"users": {userID}}, &response, limits)); refused != nil {
		return "", refused
	}
	if response.Channel.ID == "" {
		return "", &Refusal{Failure: models.ChatPostChannelNotFound}
	}
	return response.Channel.ID, nil
}

func (c *Client) PostEphemeral(ctx context.Context, token, channelID, userID, text string, limits *Limits) *Refusal {
	return refusal(c.call(ctx, "chat.postEphemeral", token, url.Values{"channel": {channelID}, "user": {userID}, "text": {text}}, nil, limits))
}

func (c *Client) OpenModal(ctx context.Context, token, triggerID string, view map[string]any, limits *Limits) (string, *Refusal) {
	form := url.Values{"trigger_id": {triggerID}}
	if err := setJSON(form, "view", view); err != nil {
		return "", refusal(err)
	}
	var response struct {
		View struct {
			ID string `json:"id"`
		} `json:"view"`
	}
	if refused := refusal(c.call(ctx, "views.open", token, form, &response, limits)); refused != nil {
		return "", refused
	}
	return response.View.ID, nil
}

func (c *Client) UpdateModal(ctx context.Context, token, viewID string, view map[string]any, limits *Limits) *Refusal {
	form := url.Values{"view_id": {viewID}}
	if err := setJSON(form, "view", view); err != nil {
		return refusal(err)
	}
	return refusal(c.call(ctx, "views.update", token, form, nil, limits))
}

func parseRetryAfter(value string) time.Duration {
	seconds, _ := strconv.Atoi(value)
	return time.Duration(seconds) * time.Second
}
