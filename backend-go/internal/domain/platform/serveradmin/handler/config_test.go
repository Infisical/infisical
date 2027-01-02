package handler_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	instanceconfigmodels "github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	"github.com/infisical/api/internal/domain/platform/serveradmin/handler"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type fakeInstanceConfig struct{ settings instanceconfigmodels.Settings }

func (f *fakeInstanceConfig) GetSettings(context.Context) (*instanceconfigmodels.Settings, error) {
	return &f.settings, nil
}

func (f *fakeInstanceConfig) GetOverridableEnv(context.Context) (*instanceconfigmodels.OverridableEnv, error) {
	return &instanceconfigmodels.OverridableEnv{DisablePublicSecretSharing: true, V4RolloutPercentage: 40}, nil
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
}

func ptr[T any](v T) *T { return &v }

func newServer() *server {
	return &server{
		auth: &fakeAuthenticator{},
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
	s.mux = chi.NewRouter()
	router := route.NewRouter(s.mux, &route.Hooks{WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write}, nil)
	router.Route("/api/v1/admin", handler.New(handler.Deps{
		InstanceConfig: s.config, Authenticator: s.auth, UpdateCheck: s.updates, License: fakeLicense{}, Instance: s.instance,
	}).Register)
	res := httptest.NewRecorder()
	s.mux.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/api/v1/admin/config", nil))
	var body map[string]any
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &body))
	return res.Code, body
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
