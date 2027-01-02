package slack

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/platform/egress"
)

func testClient(t *testing.T, handler http.HandlerFunc) *Client {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client := New(egress.Policy{AllowInternal: true}, "test-state-key", slog.New(slog.DiscardHandler))
	client.apiURL = server.URL + "/"
	return client
}

func TestLookupUserByEmailAndFindUserEmail_RequireVerifiedFullMember(t *testing.T) {
	for _, tc := range []struct {
		name      string
		fields    map[string]bool
		wantID    string
		wantEmail string
	}{
		{"verified", map[string]bool{"is_email_confirmed": true}, "U1", "a@example.com"},
		{"unconfirmed", map[string]bool{"is_email_confirmed": false}, "", ""},
		{"absent confirmation", nil, "", ""},
		{"guest", map[string]bool{"is_email_confirmed": true, "is_restricted": true}, "", ""},
		{"single-channel guest", map[string]bool{"is_email_confirmed": true, "is_ultra_restricted": true}, "", ""},
		{"bot", map[string]bool{"is_email_confirmed": true, "is_bot": true}, "", ""},
		{"deactivated", map[string]bool{"is_email_confirmed": true, "deleted": true}, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/users.lookupByEmail":
					if r.FormValue("email") != "a@example.com" {
						t.Error("missing email parameter")
					}
				case "/users.info":
					if r.FormValue("user") != "U1" {
						t.Error("missing user parameter")
					}
				default:
					t.Errorf("unexpected Slack method %s", r.URL.Path)
				}
				user := map[string]any{"id": "U1", "profile": map[string]string{"email": "a@example.com"}}
				for key, value := range tc.fields {
					user[key] = value
				}
				if err := json.NewEncoder(w).Encode(map[string]any{"ok": true, "user": user}); err != nil {
					t.Error(err)
				}
			})
			if id, refused := client.LookupUserByEmail(t.Context(), "test-token", "a@example.com", nil); id != tc.wantID || refused != nil {
				t.Errorf("lookup = %q, %v; want %q, nil", id, refused, tc.wantID)
			}
			if email, refused := client.FindUserEmail(t.Context(), "test-token", "U1", nil); email != tc.wantEmail || refused != nil {
				t.Errorf("email = %q, %v; want %q, nil", email, refused, tc.wantEmail)
			}
		})
	}
}

func TestLookupUserByEmail_MapsMissingUserAndRevokedToken(t *testing.T) {
	for _, code := range []string{"users_not_found", "token_revoked"} {
		t.Run(code, func(t *testing.T) {
			client := testClient(t, func(w http.ResponseWriter, _ *http.Request) {
				if err := json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": code}); err != nil {
					t.Error(err)
				}
			})
			id, refused := client.LookupUserByEmail(t.Context(), "test-token", "a@example.com", nil)
			if id != "" {
				t.Errorf("user ID = %q, want missing", id)
			}
			if code == "users_not_found" {
				if refused != nil {
					t.Errorf("missing user returned a refusal: %v", refused)
				}
			} else if refused == nil || *refused != (Refusal{Failure: models.ChatPostAuthRejected, ProviderError: code}) {
				t.Errorf("refusal = %v, want auth-rejected with %s", refused, code)
			}
		})
	}
}

func TestRefusal_MapsSlackErrorAndPreservesPlatformCode(t *testing.T) {
	for code, want := range map[string]models.ChatPostFailure{
		"not_in_channel":    models.ChatPostNotInChannel,
		"channel_not_found": models.ChatPostChannelNotFound,
		"is_archived":       models.ChatPostArchived,
		"invalid_auth":      models.ChatPostAuthRejected,
		"not_authed":        models.ChatPostAuthRejected,
		"token_revoked":     models.ChatPostAuthRejected,
		"account_inactive":  models.ChatPostAuthRejected,
		"token_expired":     models.ChatPostAuthRejected,
		"msg_too_long":      models.ChatPostOther,
	} {
		t.Run(code, func(t *testing.T) {
			if got := refusal(platformError(code)); *got != (Refusal{Failure: want, ProviderError: code}) {
				t.Errorf("refusal = %+v, want %s / %s", got, want, code)
			}
		})
	}
	for _, failure := range []models.ChatPostFailure{models.ChatPostRateLimited, models.ChatPostUnreachable} {
		if got := refusal(&apiError{failure: failure}); *got != (Refusal{Failure: failure}) {
			t.Errorf("refusal = %+v, want %s", got, failure)
		}
	}
	if got := refusal(errors.New("unknown")); *got != (Refusal{Failure: models.ChatPostOther}) {
		t.Errorf("refusal = %+v, want other", got)
	}
}

func TestListChannels_UsesPublicAndPrivateCursorsAndRejectsRateLimits(t *testing.T) {
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/conversations.list" || r.FormValue("limit") != "1000" || r.FormValue("types") != "public_channel,private_channel" {
			t.Error("unexpected Slack channel query")
		}
		var body json.RawMessage
		switch r.FormValue("cursor") {
		case "":
			body = json.RawMessage(`{"ok":true,"channels":[{"id":"C1","name_normalized":"ops"}],"response_metadata":{"next_cursor":"page2"}}`)
		case "page2":
			body = json.RawMessage(`{"ok":true,"channels":[{"id":"C2","name_normalized":"alerts","is_archived":true}]}`)
		}
		if err := json.NewEncoder(w).Encode(body); err != nil {
			t.Error(err)
		}
	})
	channels, err := client.ListChannels(t.Context(), "test-token")
	if err != nil || len(channels) != 2 || channels[0] != (Channel{ID: "C1", Name: "ops"}) || channels[1] != (Channel{ID: "C2", Name: "alerts", IsArchived: true}) {
		t.Fatalf("channels = %+v, error = %v", channels, err)
	}

	client = testClient(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "30")
		w.WriteHeader(http.StatusTooManyRequests)
	})
	result := client.PostEphemeral(t.Context(), "test-token", "C1", "U1", "test", &Limits{Timeout: time.Second})
	if result == nil || result.Failure != models.ChatPostRateLimited {
		t.Errorf("rate limit = %+v", result)
	}
}
