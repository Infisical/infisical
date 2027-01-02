package handler_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	instanceconfigmodels "github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	instanceconfigservice "github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	"github.com/infisical/api/internal/domain/platform/serveradmin/handler"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type fakeInstanceConfig struct {
	settings     instanceconfigmodels.Settings
	consoleReads int
}

func (f *fakeInstanceConfig) GetSettings(context.Context) (*instanceconfigmodels.Settings, error) {
	return &f.settings, nil
}

func (f *fakeInstanceConfig) GetOverridableEnv(context.Context) (*instanceconfigmodels.OverridableEnv, error) {
	return &instanceconfigmodels.OverridableEnv{DisablePublicSecretSharing: true, V4RolloutPercentage: 40}, nil
}

func (f *fakeInstanceConfig) GetIntegrationCredentials(context.Context) (*instanceconfigservice.IntegrationCredentials, error) {
	f.consoleReads++
	return &instanceconfigservice.IntegrationCredentials{
		Slack:               instanceconfigmodels.SlackAppCredentials{ClientID: "slack-id", ClientSecret: "slack-secret", SigningSecret: "slack-signing"},
		MicrosoftTeams:      instanceconfigmodels.MicrosoftTeamsAppCredentials{AppID: "teams-app"},
		GitHubAppConnection: instanceconfigmodels.GitHubAppCredentials{AppSlug: "infisical"},
	}, nil
}

func (f *fakeInstanceConfig) GetEnvOverridesOrganized(context.Context) (instanceconfigmodels.OrganizedEnvOverrides, error) {
	f.consoleReads++
	return instanceconfigmodels.OrganizedEnvOverrides{
		{Key: "stripe", Name: "Stripe", Fields: []instanceconfigmodels.OrganizedEnvOverrideField{
			{Key: "STRIPE_KEY", Value: "sk", HasEnvEntry: true, Description: "The Stripe key."},
		}},
		{Key: "aws", Name: "AWS", Fields: []instanceconfigmodels.OrganizedEnvOverrideField{{Key: "AWS_KEY"}}},
	}, nil
}

type fakeAuthenticator struct {
	caller *auth.Identity
	err    error
}

func (f *fakeAuthenticator) Authenticate(context.Context, *http.Request) (*auth.Identity, error) {
	return f.caller, f.err
}

type fakeUpdateCheck struct{ version string }

func (f fakeUpdateCheck) AvailableUpdateVersion(context.Context) string { return f.version }

type fakeLicense struct{}

func (fakeLicense) HasOfflineLicenseKey() bool { return true }

type server struct {
	mux      *chi.Mux
	config   *fakeInstanceConfig
	auth     *fakeAuthenticator
	instance handler.Instance
	updates  fakeUpdateCheck
	cache    *fakeCache
	cron     *fakeCron
}

func ptr[T any](v T) *T { return &v }

func newServer() *server {
	return &server{
		auth:  &fakeAuthenticator{},
		cache: &fakeCache{},
		cron:  &fakeCron{},
		config: &fakeInstanceConfig{settings: instanceconfigmodels.Settings{
			ID: uuid.MustParse("00000000-0000-0000-0000-000000000000"), InstanceID: uuid.MustParse("11111111-1111-4111-8111-111111111111"),
			Initialized: ptr(true), AllowSignUp: ptr(true), EnabledLoginMethods: []string{"email"},
			AdminIdentityIDs: []string{"identity-1"}, OnboardingCompleted: true,
			CreatedAt: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC),
		}},
		instance: handler.Instance{FipsEnabled: func() bool { return true }, MaintenanceMode: true, HasInstanceSetupToken: true},
	}
}

func (s *server) get(t *testing.T) (int, map[string]any) {
	t.Helper()
	status, raw := s.getPath(t, "/api/v1/admin/config")
	var body map[string]any
	require.NoError(t, json.Unmarshal(raw, &body))
	return status, body
}

// getPath serves one request. Authenticated routes see the caller the fake authenticator holds.
func (s *server) getPath(t *testing.T, path string) (int, []byte) {
	t.Helper()
	return s.serve(t, http.MethodGet, path, "")
}

func (s *server) serve(t *testing.T, method, path, body string) (int, []byte) {
	t.Helper()
	s.mux = chi.NewRouter()
	errors := httpx.NewErrorWriter(slog.New(slog.DiscardHandler))
	router := route.NewRouter(s.mux, &route.Hooks{
		WriteError: errors.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if s.auth.caller == nil {
						errors.Write(w, r, errutil.Unauthorized("Token missing"))
						return
					}
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), s.auth.caller)))
				})
			}
		},
	}, nil)
	router.Route("/api/v1/admin", handler.New(handler.Deps{
		InstanceConfig: s.config, AdminConsole: s.config, Authenticator: s.auth, UpdateCheck: s.updates,
		License: fakeLicense{}, Instance: s.instance, Cache: s.cache, Cron: s.cron, Telemetry: fakeTelemetry{s.cache},
	}).Register)
	res := httptest.NewRecorder()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	s.mux.ServeHTTP(res, req)
	return res.Code, res.Body.Bytes()
}

var adminOnlyFields = []string{
	"instanceId", "createdAt", "trustLdapEmails", "onboardingCompleted", "adminIdentityIds", "isMigrationModeOn",
	"isSecretScanningDisabled", "kubernetesAutoFetchServiceAccountToken", "paramsFolderSecretDetectionEnabled",
	"isOfflineUsageReportsEnabled",
}

func TestGetAdminConfig(t *testing.T) {
	t.Run("an anonymous caller gets what the sign-in page needs and nothing else", func(t *testing.T) {
		s := newServer()

		status, body := s.get(t)
		require.Equal(t, http.StatusOK, status)
		config := body["config"].(map[string]any)
		require.Equal(t, "00000000-0000-0000-0000-000000000000", config["id"])
		require.Equal(t, true, config["initialized"])
		require.Equal(t, []any{"email"}, config["enabledLoginMethods"])
		require.Equal(t, true, config["isPublicSecretSharingDisabled"])
		require.InDelta(t, 40, config["v4RolloutPercentage"], 0)
		require.Equal(t, false, config["isInstanceSetupTokenRequired"], "an initialized instance asks for no setup token")
		for _, nullable := range []string{
			"allowedSignUpDomain", "defaultAuthOrgId", "defaultAuthOrgSlug", "defaultAuthOrgAuthEnforced", "defaultAuthOrgAuthMethod",
			"authConsentContent", "pageFrameContent", "allowedStorageHostnames", "latestAvailableVersion", "maxSecretsPerBatchRequest",
		} {
			require.Contains(t, config, nullable)
			require.Nil(t, config[nullable], nullable)
		}
		requirements := config["passwordPolicy"].(map[string]any)["requirements"].([]any)
		require.Equal(t, "minimumLength", requirements[0].(map[string]any)["code"])
		require.NotEmpty(t, config["pkcs12PasswordPolicy"].(map[string]any)["requirements"])
		for _, hidden := range append([]string{"fipsEnabled", "isInfraManagementEnabled"}, adminOnlyFields...) {
			require.NotContains(t, config, hidden)
		}
	})

	t.Run("an instance that is not set up asks for its setup token", func(t *testing.T) {
		s := newServer()
		s.config.settings.Initialized = ptr(false)
		s.updates = fakeUpdateCheck{version: "v1.2.3"}

		_, body := s.get(t)
		config := body["config"].(map[string]any)
		require.Equal(t, true, config["isInstanceSetupTokenRequired"])
		require.Equal(t, "v1.2.3", config["latestAvailableVersion"])
	})

	t.Run("a signed-in user also learns the FIPS and infra flags", func(t *testing.T) {
		s := newServer()
		s.auth.caller = &auth.Identity{Actor: auth.ActorTypeUser}

		_, body := s.get(t)
		config := body["config"].(map[string]any)
		require.Equal(t, true, config["fipsEnabled"])
		require.Equal(t, false, config["isInfraManagementEnabled"])
		for _, hidden := range adminOnlyFields {
			require.NotContains(t, config, hidden)
		}
	})

	t.Run("a server admin gets the whole configuration", func(t *testing.T) {
		s := newServer()
		s.auth.caller = &auth.Identity{Actor: auth.ActorTypeUser, IsSuperAdmin: true}

		_, body := s.get(t)
		config := body["config"].(map[string]any)
		require.Equal(t, "11111111-1111-4111-8111-111111111111", config["instanceId"])
		require.Equal(t, "2026-01-02T03:04:05.000Z", config["createdAt"])
		require.Contains(t, config, "trustLdapEmails")
		require.Nil(t, config["trustLdapEmails"])
		require.Equal(t, true, config["onboardingCompleted"])
		require.Equal(t, []any{"identity-1"}, config["adminIdentityIds"])
		require.Equal(t, true, config["isMigrationModeOn"])
		require.Equal(t, false, config["isSecretScanningDisabled"])
		require.Equal(t, true, config["isOfflineUsageReportsEnabled"])
	})

	t.Run("a bad credential is refused rather than treated as anonymous", func(t *testing.T) {
		s := newServer()
		s.auth.err = errutil.Unauthorized("Invalid token")

		status, body := s.get(t)
		require.Equal(t, http.StatusUnauthorized, status)
		require.Equal(t, "Invalid token", body["message"])
	})
}

func TestAdminConsoleReads(t *testing.T) {
	admin := &auth.Identity{Actor: auth.ActorTypeUser, IsSuperAdmin: true}

	t.Run("a server admin reads the stored integration credentials", func(t *testing.T) {
		s := newServer()
		s.auth.caller = admin
		s.config.settings.SlackCommandsEnabled = true

		status, raw := s.getPath(t, "/api/v1/admin/integrations")
		require.Equal(t, http.StatusOK, status)
		require.JSONEq(t, `{
			"slack": {"clientId": "slack-id", "clientSecret": "slack-secret", "signingSecret": "slack-signing", "commandsEnabled": true},
			"microsoftTeams": {"appId": "teams-app", "clientSecret": "", "botId": ""},
			"gitHubAppConnection": {"clientId": "", "clientSecret": "", "appSlug": "infisical", "appId": "", "privateKey": ""}
		}`, string(raw))
	})

	t.Run("env overrides keep their display order", func(t *testing.T) {
		s := newServer()
		s.auth.caller = admin

		status, raw := s.getPath(t, "/api/v1/admin/env-overrides")
		require.Equal(t, http.StatusOK, status)
		require.Equal(t, `{"stripe":{"name":"Stripe","fields":[{"key":"STRIPE_KEY","value":"sk","hasEnvEntry":true,"description":"The Stripe key."}]},`+
			`"aws":{"name":"AWS","fields":[{"key":"AWS_KEY","value":"","hasEnvEntry":false}]}}`, strings.TrimSpace(string(raw)))
	})

	t.Run("anyone else is refused before anything is read", func(t *testing.T) {
		for _, path := range []string{"/api/v1/admin/integrations", "/api/v1/admin/env-overrides"} {
			s := newServer()
			status, _ := s.getPath(t, path)
			require.Equal(t, http.StatusUnauthorized, status, path)

			s.auth.caller = &auth.Identity{Actor: auth.ActorTypeUser}
			status, raw := s.getPath(t, path)
			require.Equal(t, http.StatusForbidden, status, path)
			require.Contains(t, string(raw), "Requires elevated super admin privileges")
			require.Zero(t, s.config.consoleReads, path)
		}
	})
}
