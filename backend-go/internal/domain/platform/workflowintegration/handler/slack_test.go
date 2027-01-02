package handler_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/handler"
	"github.com/infisical/api/internal/domain/platform/workflowintegration/service"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type slackCallbacks struct {
	valid                                  bool
	raw, timestamp, signature, interaction string
	command                                *service.SlackCommandResponse
}

func (s *slackCallbacks) IsSignatureValid(_ context.Context, body []byte, timestamp, signature string) (bool, error) {
	s.raw, s.timestamp, s.signature = string(body), timestamp, signature
	return s.valid, nil
}

func (s *slackCallbacks) Acknowledge(_ context.Context, body string) (json.RawMessage, error) {
	s.interaction = body
	return nil, nil
}

func (s *slackCallbacks) AcknowledgeCommand(context.Context, string) (*service.SlackCommandResponse, error) {
	return s.command, nil
}

func postSlackCallback(t *testing.T, callback *slackCallbacks, endpoint, raw string) *httptest.ResponseRecorder {
	t.Helper()
	mux := chi.NewRouter()
	writer := httpx.NewErrorWriter(slog.New(slog.DiscardHandler))
	router := route.NewRouter(mux, &route.Hooks{
		WriteError: writer.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					w.WriteHeader(http.StatusUnauthorized)
				})
			}
		},
	}, nil)
	prefix := listPath + "/slack"
	router.Route(prefix, handler.NewSlack(nil, callback, nil).Register)
	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, prefix+endpoint, strings.NewReader(raw))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("X-Slack-Request-Timestamp", "1800000000")
	req.Header.Set("X-Slack-Signature", "v0=test")
	res := httptest.NewRecorder()
	mux.ServeHTTP(res, req)
	return res
}

func TestSlackInteractionRoute_VerifiesAndPreservesRawForm(t *testing.T) {
	const raw = "payload=%7B%7D&encoded=one+two&encoded=one%20two"
	callback := &slackCallbacks{}
	res := postSlackCallback(t, callback, "/interactions", raw)
	require.Equal(t, http.StatusUnauthorized, res.Code)
	require.Contains(t, res.Body.String(), "Slack request signature is missing, expired or invalid")
	require.Empty(t, callback.interaction)
	callback.valid = true
	res = postSlackCallback(t, callback, "/interactions", raw)
	require.Equal(t, http.StatusOK, res.Code)
	require.Empty(t, res.Body.String())
	require.Equal(t, raw, callback.raw)
	require.Equal(t, raw, callback.interaction)
	require.Equal(t, "1800000000", callback.timestamp)
	require.Equal(t, "v0=test", callback.signature)
}

func TestSlackCommandRoute_EmptyUnauthorizedAndEphemeralResponse(t *testing.T) {
	callback := &slackCallbacks{command: &service.SlackCommandResponse{Text: "help"}}
	res := postSlackCallback(t, callback, "/commands", "command=%2Finfisical")
	require.Equal(t, http.StatusUnauthorized, res.Code)
	require.Empty(t, res.Body.String())
	callback.valid = true
	res = postSlackCallback(t, callback, "/commands", "command=%2Finfisical")
	require.Equal(t, http.StatusOK, res.Code)
	require.JSONEq(t, `{"response_type":"ephemeral","text":"help"}`, res.Body.String())
	callback.raw = ""
	res = postSlackCallback(t, callback, "/commands", strings.Repeat("x", 16*1024+1))
	require.Equal(t, http.StatusUnprocessableEntity, res.Code)
	require.Empty(t, callback.raw)
}
