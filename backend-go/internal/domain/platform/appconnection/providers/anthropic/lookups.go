package anthropic

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"syscall"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const (
	modelPageLimit = "1000"
	maxModelPages  = 5
	maxErrorDetail = 300
)

type modelJSON struct {
	ID          string  `json:"id"`
	DisplayName string  `json:"displayName"`
	Family      *string `json:"family"`
	CreatedAt   *string `json:"createdAt"`
}

type modelsResponse struct {
	Models []modelJSON `json:"models"`
}

type modelPage struct {
	Data []struct {
		ID          string  `json:"id"`
		DisplayName string  `json:"display_name"`
		CreatedAt   *string `json:"created_at"`
	} `json:"data"`
	HasMore bool   `json:"has_more"`
	LastID  string `json:"last_id"`
}

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	route.Register(r, route.Route[registry.LookupRequest, modelsResponse]{
		Method: http.MethodGet, Path: "/{connectionId}/models", OperationID: "listAnthropicConnectionModels",
		Hidden: true, Auth: route.Auth(auth.AuthModeJWT), RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*modelsResponse, error) {
			connection, err := req.Connect(ctx, deps, models.ProviderAnthropic)
			if err != nil {
				return nil, err
			}
			apiKey, _ := connection.Credentials["apiKey"].(string) //nolint:errcheck // The stored credentials schema requires a string.
			return listModels(ctx, deps, apiKey)
		},
	})
}

func listModels(ctx context.Context, deps *registry.RouteDeps, apiKey string) (*modelsResponse, error) {
	result := &modelsResponse{Models: []modelJSON{}}
	afterID := ""
	for range maxModelPages {
		page, err := fetchModelPage(ctx, deps.Deps, apiKey, afterID)
		if err != nil {
			return nil, err
		}
		for _, model := range page.Data {
			name := model.DisplayName
			if name == "" {
				name = model.ID
			}
			result.Models = append(result.Models, modelJSON{
				ID: model.ID, DisplayName: name, Family: modelFamily(model.DisplayName), CreatedAt: model.CreatedAt,
			})
		}
		if !page.HasMore || page.LastID == "" {
			return result, nil
		}
		afterID = page.LastID
	}
	deps.Logger.WarnContext(ctx, "Anthropic model list truncated", slog.Int("maxPages", maxModelPages))
	return result, nil
}

func fetchModelPage(ctx context.Context, deps *registry.Deps, apiKey, afterID string) (*modelPage, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiBaseURL+"/models", http.NoBody)
	if err != nil {
		return nil, lookupError("Couldn't reach Anthropic")
	}
	query := req.URL.Query()
	query.Set("limit", modelPageLimit)
	if afterID != "" {
		query.Set("after_id", afterID)
	}
	req.URL.RawQuery = query.Encode()
	req.Header.Set("x-api-key", apiKey)
	req.Header.Set("anthropic-version", apiVersion)
	res, err := deps.Get(req)
	if err != nil {
		return nil, lookupError(transportErrorDetail(err))
	}
	defer res.Body.Close() //nolint:errcheck // Nothing to recover when closing a read-only body.
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, lookupError(responseErrorDetail(res))
	}
	var page modelPage
	if err := json.NewDecoder(res.Body).Decode(&page); err != nil {
		return nil, lookupError(transportErrorDetail(err))
	}
	return &page, nil
}

func modelFamily(name string) *string {
	var parts []string
	for word := range strings.SplitSeq(name, " ") {
		if word != "" && !strings.ContainsAny(word, "0123456789") {
			parts = append(parts, word)
		}
	}
	if len(parts) == 0 {
		return nil
	}
	family := strings.Join(parts, " ")
	return &family
}

func lookupError(detail string) error {
	return errutil.BadRequest("Couldn't list models: %s", detail)
}

func transportErrorDetail(err error) string {
	var networkErr net.Error
	var dnsErr *net.DNSError
	switch {
	case errors.Is(err, context.Canceled):
		return "The request to Anthropic was cancelled" //nolint:misspell // This spelling is part of the API error message.
	case errors.As(err, &networkErr) && networkErr.Timeout():
		return "Anthropic didn't respond in time"
	case errors.Is(err, egress.ErrResponseTooLarge):
		return "Couldn't reach Anthropic (ERR_BAD_RESPONSE)"
	case errors.As(err, &dnsErr) && dnsErr.IsNotFound:
		return "Couldn't reach Anthropic (ENOTFOUND)"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "Couldn't reach Anthropic (ECONNREFUSED)"
	case errors.Is(err, syscall.ECONNRESET):
		return "Couldn't reach Anthropic (ECONNRESET)"
	default:
		return "Couldn't reach Anthropic"
	}
}

func responseErrorDetail(res *http.Response) string {
	switch res.StatusCode {
	case http.StatusUnauthorized:
		return "Anthropic rejected the connection's API key"
	case http.StatusForbidden:
		return "The connection's Anthropic API key doesn't have permission for this"
	case http.StatusTooManyRequests:
		return "Anthropic rate limited the request. Try again shortly"
	case 529:
		return "Anthropic is overloaded. Try again shortly"
	}
	var body struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.NewDecoder(res.Body).Decode(&body); err == nil && strings.TrimSpace(body.Error.Message) != "" {
		detail := []rune(body.Error.Message)
		return string(detail[:min(len(detail), maxErrorDetail)])
	}
	return fmt.Sprintf("Anthropic responded with status %d", res.StatusCode)
}
