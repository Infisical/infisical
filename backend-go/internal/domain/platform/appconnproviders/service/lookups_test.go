package service

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// fakeConnector hands out one connection and records which apps a lookup asked for.
type fakeConnector struct {
	connection *models.Revealed
	err        error
	allowed    []models.App
	saved      []any
}

func (f *fakeConnector) Connect(_ context.Context, _ *auth.Identity, allowed []models.App, _ uuid.UUID) (*models.Revealed, error) {
	f.allowed = allowed
	if f.err != nil {
		return nil, f.err
	}
	return f.connection, nil
}

func (f *fakeConnector) SaveRefreshedCredentials(_ context.Context, _ uuid.UUID, credentials any, _ string) error {
	f.saved = append(f.saved, credentials)
	return nil
}

// newTestLookups serves the provider from handler and returns lookups whose connection carries
// credentials built from the server's URL.
func newTestLookups(t *testing.T, app models.App, handler http.HandlerFunc, credentials func(serverURL string) map[string]any) (*Lookups, *fakeConnector) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	raw, err := json.Marshal(credentials(server.URL))
	require.NoError(t, err)
	connector := &fakeConnector{connection: &models.Revealed{ID: uuid.New(), App: app, Credentials: raw}}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	return NewLookups(context.Background(), logger, &LookupsDeps{Connector: connector, HTTP: server.Client()}), connector
}

func requireBadRequest(t *testing.T, err error, message string) {
	t.Helper()
	var refusal *errutil.Error
	require.ErrorAs(t, err, &refusal)
	require.Equal(t, http.StatusBadRequest, refusal.Status)
	require.Equal(t, message, refusal.Message)
}

type providerTestTransport struct {
	target *url.URL
	next   http.RoundTripper
}

func (p providerTestTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	request := req.Clone(req.Context())
	request.Host = req.URL.Host
	request.URL.Scheme, request.URL.Host = p.target.Scheme, p.target.Host
	return p.next.RoundTrip(request)
}

func newFixedHostTestLookups(t *testing.T, app models.App, handler http.HandlerFunc, credentials map[string]any) (*Lookups, *fakeConnector) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	target, err := url.Parse(server.URL)
	require.NoError(t, err)
	client := server.Client()
	client.Transport = providerTestTransport{target: target, next: client.Transport}
	raw, err := json.Marshal(credentials)
	require.NoError(t, err)
	connector := &fakeConnector{connection: &models.Revealed{ID: uuid.New(), App: app, Credentials: raw}}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	return NewLookups(t.Context(), logger, &LookupsDeps{Connector: connector, HTTP: client}), connector
}

func TestLookup_RefusesRedirect(t *testing.T) {
	var followed atomic.Bool
	lookups, connector := newTestLookups(t, models.AppLiteLLM, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/next" {
			followed.Store(true)
			return
		}
		http.Redirect(w, r, "/next", http.StatusTemporaryRedirect)
	}, func(serverURL string) map[string]any {
		return map[string]any{"instanceUrl": serverURL, "apiKey": "key"}
	})
	_, err := lookups.ListLiteLLMModels(t.Context(), &auth.Identity{}, connector.connection.ID)
	requireBadRequest(t, err, "Failed to list LiteLLM models: Request failed with status code 307")
	require.False(t, followed.Load())
	require.Empty(t, connector.saved)
}

func TestLookupStopsWhenConnectIsRefused(t *testing.T) {
	called := false
	lookups, connector := newTestLookups(t, models.AppLiteLLM, func(http.ResponseWriter, *http.Request) { called = true },
		func(serverURL string) map[string]any {
			return map[string]any{"instanceUrl": serverURL, "apiKey": "key"}
		})
	connector.err = errutil.Forbidden("You are not allowed to connect-app-connections on app-connections")

	_, err := lookups.ListLiteLLMModels(context.Background(), &auth.Identity{}, uuid.New())

	require.ErrorIs(t, err, connector.err)
	require.Equal(t, []models.App{models.AppLiteLLM}, connector.allowed)
	require.False(t, called, "the provider must not be called for a refused actor")
}

func TestListLiteLLMUsers(t *testing.T) {
	var query map[string][]string
	lookups, _ := newTestLookups(t, models.AppLiteLLM, func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/user/list", r.URL.Path)
		require.Equal(t, "Bearer key", r.Header.Get("Authorization"))
		query = r.URL.Query()
		_, _ = w.Write([]byte(`{"users":[{"user_id":"u1","user_email":"a@b.c"},{"user_id":"u2","user_alias":"alias"},{"user_id":"u3"}]}`))
	}, func(serverURL string) map[string]any {
		return map[string]any{"instanceUrl": serverURL + "/", "apiKey": "key"}
	})

	preview, err := lookups.ListLiteLLMUsers(context.Background(), &auth.Identity{}, uuid.New(), "")
	require.NoError(t, err)
	require.Equal(t, []LiteLLMListItem{{ID: "u1", Name: "a@b.c"}, {ID: "u2", Name: "alias"}, {ID: "u3", Name: "u3"}}, preview)
	require.Equal(t, map[string][]string{"page_size": {"10"}}, query)

	_, err = lookups.ListLiteLLMUsers(context.Background(), &auth.Identity{}, uuid.New(), "a@")
	require.NoError(t, err)
	require.Equal(t, map[string][]string{"page_size": {"50"}, "user_email": {"a@"}}, query)
}

func TestListLiteLLMModelsFailure(t *testing.T) {
	lookups, _ := newTestLookups(t, models.AppLiteLLM, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}, func(serverURL string) map[string]any {
		return map[string]any{"instanceUrl": serverURL, "apiKey": "key"}
	})

	_, err := lookups.ListLiteLLMModels(context.Background(), &auth.Identity{}, uuid.New())

	requireBadRequest(t, err, "Failed to list LiteLLM models: Request failed with status code 401")
}

func TestListKeeperSharedFolders(t *testing.T) {
	var commands []string
	lookups, _ := newTestLookups(t, models.AppKeeper, func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/api/v1/executecommand", r.URL.Path)
		require.Equal(t, "key", r.Header.Get("api-key"))
		var body struct{ Command string }
		require.NoError(t, json.NewDecoder(r.Body).Decode(&body))
		commands = append(commands, body.Command)
		if body.Command == "sync-down" {
			_, _ = w.Write([]byte(`{"status":"success"}`))
			return
		}
		_, _ = w.Write([]byte(`{"status":"success","data":[
			{"shared_folder_uid":"uidB","name":"Zeta"},
			{"shared_folder_uid":"-starts-with-dash","name":"Skipped"},
			{"shared_folder_uid":"uidA","name":""},
			{"shared_folder_uid":"uidC","name":"Alpha"}]}`))
	}, func(serverURL string) map[string]any {
		return map[string]any{"instanceUrl": serverURL, "apiKey": "key"}
	})

	folders, err := lookups.ListKeeperSharedFolders(context.Background(), &auth.Identity{}, uuid.New())

	require.NoError(t, err)
	require.Equal(t, []string{"sync-down", "list-sf --format=json"}, commands)
	require.Equal(t, []KeeperSharedFolder{{UID: "uidC", Name: "Alpha"}, {UID: "uidB", Name: "Zeta"}, {UID: "uidA", Name: "uidA"}}, folders)
}

func TestListKeeperSharedFoldersRefusedCommand(t *testing.T) {
	lookups, _ := newTestLookups(t, models.AppKeeper, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"status":"error","error":" not allowed "}`))
	}, func(serverURL string) map[string]any {
		return map[string]any{"instanceUrl": serverURL, "apiKey": "key"}
	})

	_, err := lookups.ListKeeperSharedFolders(context.Background(), &auth.Identity{}, uuid.New())

	requireBadRequest(t, err, "Unable to list Keeper shared folders: Keeper Commander failed to run 'sync-down' (403 status): not allowed")
}

func TestListOktaAppsKeepsActiveOIDCClients(t *testing.T) {
	lookups, _ := newTestLookups(t, models.AppOkta, func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/api/v1/apps", r.URL.Path)
		require.Equal(t, "SSWS token", r.Header.Get("Authorization"))
		_, _ = w.Write([]byte(`[
			{"id":"1","label":"Kept","name":"oidc_client","status":"ACTIVE"},
			{"id":"2","label":"Inactive","name":"oidc_client","status":"INACTIVE"},
			{"id":"3","label":"Saml","name":"saml","status":"ACTIVE"}]`))
	}, func(serverURL string) map[string]any {
		return map[string]any{"instanceUrl": serverURL, "apiToken": "token"}
	})

	apps, err := lookups.ListOktaApps(context.Background(), &auth.Identity{}, uuid.New())

	require.NoError(t, err)
	require.Len(t, apps, 1)
	require.Equal(t, "Kept", apps[0].Label)
}

func TestConnectDirectRefusesGatewayConnections(t *testing.T) {
	lookups, connector := newTestLookups(t, models.AppOkta, func(http.ResponseWriter, *http.Request) {},
		func(serverURL string) map[string]any { return map[string]any{"instanceUrl": serverURL} })
	gatewayID := uuid.New()
	connector.connection.GatewayID = &gatewayID

	var credentials oktaCredentials
	_, err := lookups.connectDirect(context.Background(), &auth.Identity{}, models.AppOkta, uuid.New(), &credentials)

	var refusal *errutil.Error
	require.ErrorAs(t, err, &refusal)
	require.Equal(t, http.StatusNotImplemented, refusal.Status)
}
