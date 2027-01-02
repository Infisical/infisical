package service

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/egress"
)

func TestValidateKeptHTTPCredentials(t *testing.T) {
	for _, tc := range []struct {
		app                                         models.App
		method, path, credential, authHeader, reply string
	}{
		{models.AppOnePass, "api-token", "/v1/vaults", "apiToken", "Authorization", "[]"},
		{models.AppHCVault, "access-token", "/v1/auth/token/lookup-self", "accessToken", "X-Vault-Token", "{}"},
		{models.AppHeroku, "auth-token", "/apps", "authToken", "Authorization", "[]"},
		{models.AppRailway, "account-token", "/graphql/v2", "apiToken", "Authorization", `{"data":{"me":{"id":"example"}}}`},
		{models.AppSupabase, "access-token", "/v1/projects", "accessKey", "Authorization", "[]"},
		{models.AppTerraformCloud, "api-token", "/api/v2/organizations", "apiToken", "Authorization", `{"data":[]}`},
		{models.AppVercel, "api-token", "/v2/user", "apiToken", "Authorization", "{}"},
	} {
		t.Run(string(tc.app), func(t *testing.T) {
			key := uuid.NewString()
			if tc.app == models.AppHeroku {
				key = "HRKU-" + key
			}
			auth := key
			if tc.app != models.AppRailway && tc.app != models.AppHCVault {
				auth = "Bearer " + key
			}
			for _, status := range []int{http.StatusOK, http.StatusForbidden} {
				lookups, _ := newFixedHostTestLookups(t, tc.app, func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Path != tc.path || r.Header.Get(tc.authHeader) != auth {
						t.Errorf("unexpected validation request: %s %s", r.Method, r.URL.Path)
					}
					w.WriteHeader(status)
					_, _ = io.WriteString(w, tc.reply)
				}, nil)
				fields := rawCredentials(t, map[string]any{tc.credential: " " + key + " "})
				if tc.app == models.AppOnePass || tc.app == models.AppHCVault {
					fields["instanceUrl"] = json.RawMessage(`"https://example.org/"`)
				}
				_, err := lookups.ValidateCredentials(t.Context(), tc.app, tc.method, nil)
				require.Error(t, err)
				out, err := lookups.ValidateCredentials(t.Context(), tc.app, tc.method, fields)
				if status != http.StatusOK {
					require.ErrorContains(t, err, "Failed to validate credentials")
					continue
				}
				require.NoError(t, err)
				var stored map[string]string
				require.NoError(t, json.Unmarshal(out, &stored))
				require.Equal(t, key, stored[tc.credential])
			}
		})
	}
}

func TestValidateRedisCredentials(t *testing.T) {
	server := miniredis.RunT(t)
	token := uuid.NewString()
	server.RequireAuth(token)
	lookups := &Lookups{deps: &LookupsDeps{Dial: (&net.Dialer{}).DialContext}}
	fields := rawCredentials(t, map[string]any{"host": server.Host(), "port": server.Port(), "username": "default", "password": token, "sslEnabled": false, "sslRejectUnauthorized": true})
	out, err := lookups.ValidateCredentials(t.Context(), models.AppRedis, "username-and-password", fields)
	require.NoError(t, err)
	require.Contains(t, string(out), token)
	fields["password"] = rawCredentials(t, map[string]any{"password": uuid.NewString()})["password"]
	_, err = lookups.ValidateCredentials(t.Context(), models.AppRedis, "username-and-password", fields)
	require.ErrorContains(t, err, "Unable to validate connection")
}

func TestProtocolValidatorsRespectEgressPolicy(t *testing.T) {
	for _, app := range []models.App{models.AppPostgres, models.AppMySql, models.AppMsSql, models.AppOracleDB, models.AppRedis, models.AppSSH} {
		t.Run(string(app), func(t *testing.T) {
			lookups := &Lookups{deps: &LookupsDeps{Dial: func(_ context.Context, network, addr string) (net.Conn, error) {
				require.Equal(t, "tcp", network)
				require.Equal(t, "example.org:1234", addr)
				return nil, egress.ErrBlocked
			}}}
			method := "username-and-password"
			if app == models.AppSSH {
				method = "password"
			}
			_, err := lookups.ValidateCredentials(t.Context(), app, method, nil)
			require.ErrorContains(t, err, "Host required")
			_, err = lookups.ValidateCredentials(t.Context(), app, method, rawCredentials(t, map[string]any{
				"host": "example.org", "port": 1234, "username": "example", "password": uuid.NewString(),
				"database": "example", "sslEnabled": false, "sslRejectUnauthorized": true,
			}))
			require.ErrorContains(t, err, "Local IPs not allowed as URL")
		})
	}
}

func rawCredentials(t *testing.T, values map[string]any) map[string]json.RawMessage {
	t.Helper()
	result := make(map[string]json.RawMessage, len(values))
	for key, value := range values {
		raw, err := json.Marshal(value)
		require.NoError(t, err)
		result[key] = raw
	}
	return result
}
