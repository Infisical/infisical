package fireworks

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type serviceAccountJSON struct {
	Name           string  `json:"name"`
	DisplayName    string  `json:"displayName"`
	Email          *string `json:"email,omitempty"`
	Role           string  `json:"role"`
	ServiceAccount bool    `json:"serviceAccount"`
	State          string  `json:"state"`
}

type serviceAccountsResponse struct {
	ServiceAccounts []serviceAccountJSON `json:"serviceAccounts"`
}

func registerLookups(r *route.Router, deps *registry.RouteDeps) {
	route.Register(r, route.Route[registry.LookupRequest, serviceAccountsResponse]{
		Method: http.MethodGet, Path: "/{connectionId}/service-accounts", OperationID: "listFireworksServiceAccounts",
		Hidden: true, Auth: route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth), RateLimit: route.ReadLimit,
		Handler: func(ctx context.Context, req *registry.LookupRequest) (*serviceAccountsResponse, error) {
			connection, err := req.Connect(ctx, deps, models.ProviderFireworks)
			if err != nil {
				return nil, err
			}
			apiKey, _ := connection.Credentials["apiKey"].(string)       //nolint:errcheck // The stored credentials schema requires a string.
			accountID, _ := connection.Credentials["accountId"].(string) //nolint:errcheck // The stored credentials schema requires a string.
			result := &serviceAccountsResponse{ServiceAccounts: []serviceAccountJSON{}}
			users, err := listUsers(ctx, deps.Deps, accountID, apiKey)
			if err != nil {
				deps.Logger.ErrorContext(ctx, "Failed to list Fireworks service accounts", slog.Any("error", err))
				return result, nil
			}
			for _, user := range users {
				if user.ServiceAccount {
					result.ServiceAccounts = append(result.ServiceAccounts, user)
				}
			}
			return result, nil
		},
	})
}

func listUsers(ctx context.Context, deps *registry.Deps, accountID, apiKey string) ([]serviceAccountJSON, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiBaseURL+"/v1/accounts/"+url.PathEscape(accountID)+"/users", http.NoBody)
	if err != nil {
		return nil, err
	}
	query := req.URL.Query()
	query.Set("pageSize", "200")
	query.Set("filter", "service_account=true")
	req.URL.RawQuery = query.Encode()
	req.Header.Set("Authorization", "Bearer "+apiKey)
	res, err := deps.Get(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close() //nolint:errcheck // Nothing to recover when closing a read-only body.
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, fmt.Errorf("upstream responded with status %d", res.StatusCode)
	}
	var page struct {
		Users []serviceAccountJSON `json:"users"`
	}
	if err := json.NewDecoder(res.Body).Decode(&page); err != nil {
		return nil, err
	}
	return page.Users, nil
}
