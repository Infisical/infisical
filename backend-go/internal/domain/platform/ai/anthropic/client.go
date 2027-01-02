// Package anthropic calls the Anthropic Messages API with an app connection's API key.
// Spec: backend/src/domains/platform/app-connections/ce/clients/anthropic.
// TODO(port): app-connections. This client belongs to that unit; the AI domain only needs these calls.
package anthropic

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
	"unicode/utf16"

	"github.com/infisical/api/internal/platform/httpclient"
)

const (
	apiBaseURL           = "https://api.anthropic.com/v1"
	apiVersion           = "2023-06-01"
	modelsPageSize       = 1000
	modelsMaxPages       = 5
	maxErrorDetailLength = 300
)

// Sender is the outbound HTTP client.
type Sender interface {
	Do(ctx context.Context, req *httpclient.Request) (*httpclient.Response, error)
}

type Client struct {
	logger  *slog.Logger
	http    Sender
	baseURL string
}

func New(logger *slog.Logger, sender Sender) *Client {
	return &Client{logger: logger, http: sender, baseURL: apiBaseURL}
}

// WithBaseURL points the client at a stand-in server in tests.
func (c *Client) WithBaseURL(baseURL string) *Client {
	c.baseURL = baseURL
	return c
}

type ContentBlock struct {
	Type      string          `json:"type"`
	Text      string          `json:"text,omitempty"`
	ID        string          `json:"id,omitempty"`
	Name      string          `json:"name,omitempty"`
	Input     json.RawMessage `json:"input,omitempty"`
	ToolUseID string          `json:"tool_use_id,omitempty"`
	Content   string          `json:"content,omitempty"`
	IsError   *bool           `json:"is_error,omitempty"`
}

// Message content is a plain string or a list of content blocks.
type Message struct {
	Role    string `json:"role"`
	Content any    `json:"content"`
}

type Tool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"input_schema"`
}

type ToolChoice struct {
	Type string `json:"type"`
}

type SystemBlock struct {
	Type         string        `json:"type"`
	Text         string        `json:"text"`
	CacheControl *CacheControl `json:"cache_control,omitempty"`
}

type CacheControl struct {
	Type string `json:"type"`
}

// MessageRequest.System is a plain string or a []SystemBlock.
type MessageRequest struct {
	Model      string      `json:"model"`
	MaxTokens  int         `json:"max_tokens"`
	System     any         `json:"system,omitempty"`
	Messages   []Message   `json:"messages"`
	Tools      []Tool      `json:"tools,omitempty"`
	ToolChoice *ToolChoice `json:"tool_choice,omitempty"`
}

type MessageResponse struct {
	ID         string         `json:"id"`
	Model      string         `json:"model"`
	StopReason string         `json:"stop_reason"`
	Content    []ContentBlock `json:"content"`
}

// CallError is a failed call: a transport failure (Cause) or a non-2xx reply (Status, Detail).
type CallError struct {
	Status   int
	Detail   string
	TimedOut bool
	Canceled bool
	Cause    error
}

func (e *CallError) Error() string { return ErrorMessage(e) }
func (e *CallError) Unwrap() error { return e.Cause }

// Code mirrors the axios error codes the TS backend logged.
func (e *CallError) Code() string {
	switch {
	case e.TimedOut:
		return "ECONNABORTED"
	case e.Canceled:
		return "ERR_CANCELED"
	case e.Status != 0:
		return "ERR_BAD_RESPONSE"
	}
	return ""
}

// ErrorMessage is the text a user sees for a failed Anthropic call.
func ErrorMessage(err error) string {
	var call *CallError
	if !errors.As(err, &call) {
		return "Couldn't reach Anthropic"
	}
	switch {
	case call.TimedOut:
		return "Anthropic didn't respond in time"
	case call.Canceled:
		return "The request to Anthropic was cancelled"
	}
	switch call.Status {
	case http.StatusUnauthorized:
		return "Anthropic rejected the connection's API key"
	case http.StatusForbidden:
		return "The connection's Anthropic API key doesn't have permission for this"
	case http.StatusTooManyRequests:
		return "Anthropic rate limited the request. Try again shortly"
	case 529:
		return "Anthropic is overloaded. Try again shortly"
	}
	if strings.TrimSpace(call.Detail) != "" {
		units := utf16.Encode([]rune(call.Detail))
		if len(units) > maxErrorDetailLength {
			return string(utf16.Decode(units[:maxErrorDetailLength]))
		}
		return call.Detail
	}
	if call.Status != 0 {
		return fmt.Sprintf("Anthropic responded with status %d", call.Status)
	}
	return "Couldn't reach Anthropic"
}

func (c *Client) send(ctx context.Context, apiKey, method, path string, body []byte, into any) error {
	header := http.Header{}
	header.Set("x-api-key", apiKey)
	header.Set("anthropic-version", apiVersion)
	if body != nil {
		header.Set("Content-Type", "application/json")
	}
	res, err := c.http.Do(ctx, &httpclient.Request{Method: method, URL: c.baseURL + path, Header: header, Body: body, NoRetry: true})
	if err != nil {
		return &CallError{
			TimedOut: errors.Is(err, context.DeadlineExceeded), Canceled: errors.Is(err, context.Canceled), Cause: err,
		}
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		var failure struct {
			Error struct {
				Message any `json:"message"`
			} `json:"error"`
		}
		_ = json.Unmarshal(res.Body, &failure)
		detail, _ := failure.Error.Message.(string)
		return &CallError{Status: res.StatusCode, Detail: detail}
	}
	if err := json.Unmarshal(res.Body, into); err != nil {
		return &CallError{Cause: fmt.Errorf("anthropic: reading reply: %w", err)}
	}
	return nil
}

// ListModels returns the model IDs the API key can use.
func (c *Client) ListModels(ctx context.Context, apiKey string) ([]string, error) {
	var ids []string
	afterID := ""
	hasMore := true
	for page := 0; hasMore && page < modelsMaxPages; page++ {
		query := url.Values{"limit": {strconv.Itoa(modelsPageSize)}}
		if afterID != "" {
			query.Set("after_id", afterID)
		}
		var reply struct {
			Data []struct {
				ID string `json:"id"`
			} `json:"data"`
			HasMore bool    `json:"has_more"`
			LastID  *string `json:"last_id"`
		}
		if err := c.send(ctx, apiKey, http.MethodGet, "/models?"+query.Encode(), nil, &reply); err != nil {
			return nil, err
		}
		for _, model := range reply.Data {
			ids = append(ids, model.ID)
		}
		hasMore = reply.HasMore && reply.LastID != nil && *reply.LastID != ""
		if reply.LastID != nil {
			afterID = *reply.LastID
		}
	}
	if hasMore {
		c.logger.Warn(fmt.Sprintf("Anthropic model list truncated after %d pages", modelsMaxPages))
	}
	return ids, nil
}

// CreateMessage sends one Messages API request, bounded by timeout and by ctx.
func (c *Client) CreateMessage(ctx context.Context, apiKey string, body *MessageRequest, timeout time.Duration) (*MessageResponse, error) {
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, &CallError{Cause: err}
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var reply MessageResponse
	if err := c.send(ctx, apiKey, http.MethodPost, "/messages", payload, &reply); err != nil {
		return nil, err
	}
	return &reply, nil
}
