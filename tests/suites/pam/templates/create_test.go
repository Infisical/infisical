package templates_test

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamTemplate_Create(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should store the settings and policies given and seed the defaults it leaves out", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewOfflineGateway(t, tn)

		// Action
		res := createTemplate(t, tn.Admin, map[string]any{
			"name": templateName(), "type": "postgres", "description": "db admins", "gatewayId": gw.ID,
			"policies": map[string]any{"require-reason": true, "max-session-duration": 1800},
			"settings": map[string]any{
				"recordingEnabled": false,
				"rotation":         map[string]any{"enabled": true, "intervalSeconds": 7200},
			},
		})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		got := getTemplate(t, tn.Admin, res.JSON200.Template.Id)
		require.Equal(t, "postgres", got.Type)
		require.Equal(t, "db admins", *got.Description)
		require.Equal(t, gw.ID, *got.GatewayID)
		require.Equal(t, map[string]any{"require-reason": true, "max-session-duration": float64(1800)}, got.Policies)
		require.Equal(t, false, got.Settings["recordingEnabled"])
		require.Equal(t, map[string]any{"enabled": true, "intervalSeconds": float64(7200)}, got.Settings["rotation"])
		require.Equal(t, map[string]any{"enabled": true, "intervalSeconds": float64(86400)}, got.Settings["heartbeat"])
		require.Equal(t, true, got.Settings["sessionLogMaskingBuiltInDetection"])
	})

	t.Run("should mask account credentials in output when a postgres template is created without policies", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res := createTemplate(t, tn.Admin, map[string]any{"name": templateName(), "type": "postgres"})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		got := getTemplate(t, tn.Admin, res.JSON200.Template.Id)
		require.Equal(t, map[string]any{
			"output-masking": map[string]any{"presets": []any{"account-credentials"}, "patterns": ""},
		}, got.Policies)
		require.Nil(t, got.GatewayID)
	})

	t.Run("should default accounts to the pool when a template names a pool of its own organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		poolID := newPool(t, tn)

		// Action
		res := createTemplate(t, tn.Admin, map[string]any{"name": templateName(), "type": "postgres", "gatewayPoolId": poolID})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		got := getTemplate(t, tn.Admin, res.JSON200.Template.Id)
		require.Equal(t, poolID, *got.GatewayPoolID)
		require.Nil(t, got.GatewayID)
	})

	t.Run("should refuse and keep the original when the same name is created twice", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		name := templateName()
		first := createTemplate(t, tn.Admin, map[string]any{"name": name, "type": "postgres", "description": "first"})
		pam.RequireStatus(t, http.StatusOK, first)

		// Action
		res := createTemplate(t, tn.Admin, map[string]any{"name": name, "type": "ssh", "description": "second"})

		// Assert
		pam.RequireStatus(t, http.StatusBadRequest, res)
		require.Equal(t, fmt.Sprintf("An account template named %q already exists in this project", name), apierr.Message(res.Body))
		require.Equal(t, []string{name}, templateNames(t, tn.Admin, nil))
		require.Equal(t, "first", *getTemplate(t, tn.Admin, first.JSON200.Template.Id).Description)
	})

	t.Run("should accept the same name in two organizations", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		name := templateName()
		pam.RequireStatus(t, http.StatusOK, createTemplate(t, other.Admin, map[string]any{"name": name, "type": "postgres"}))

		// Action
		res := createTemplate(t, tn.Admin, map[string]any{"name": name, "type": "postgres"})

		// Assert
		pam.RequireStatus(t, http.StatusOK, res)
		require.Equal(t, []string{name}, templateNames(t, tn.Admin, nil))
	})

	refused := []struct {
		name    string
		body    func() map[string]any
		status  int
		message string
	}{
		{
			name: "should refuse a gateway that does not exist",
			body: func() map[string]any {
				return map[string]any{"type": "postgres", "gatewayId": uuid.New()}
			},
			status: http.StatusNotFound, message: "Gateway not found in your organization",
		},
		{
			name: "should refuse a policy no account type knows",
			body: func() map[string]any {
				return map[string]any{"type": "postgres", "policies": map[string]any{"no-such-policy": true}}
			},
			status: http.StatusBadRequest, message: "Unknown PAM policy 'no-such-policy'. Valid policies for postgres: ",
		},
		{
			name: "should refuse a policy that does not apply to the account type",
			body: func() map[string]any {
				return map[string]any{"type": "postgres", "policies": map[string]any{"command-blocking": "^DROP"}}
			},
			status: http.StatusBadRequest, message: "Policy 'command-blocking' does not apply to account type 'postgres'. Valid policies for postgres: ",
		},
		{
			name: "should refuse a policy value outside its bounds",
			body: func() map[string]any {
				return map[string]any{"type": "postgres", "policies": map[string]any{"max-session-duration": 10}}
			},
			status: http.StatusBadRequest, message: "Invalid configuration for policy 'max-session-duration': ",
		},
		{
			name: "should refuse rotation settings on an account type that cannot rotate",
			body: func() map[string]any {
				return map[string]any{"type": "ssh", "settings": map[string]any{
					"rotation": map[string]any{"enabled": true, "intervalSeconds": 7200},
				}}
			},
			status: http.StatusBadRequest, message: "Credential rotation is only supported for ",
		},
		{
			name: "should refuse a rotation password symbol that could break out of the quoted statement",
			body: func() map[string]any {
				return map[string]any{"type": "postgres", "settings": map[string]any{"passwordRequirements": map[string]any{
					"length": 24, "allowedSymbols": "!'",
					"required": map[string]any{"digits": 1, "lowercase": 1, "uppercase": 1, "symbols": 1},
				}}}
			},
			status: http.StatusBadRequest, message: "Allowed symbols may only include: !@#$%^&*()-_=+[]{}|:,.<>/~",
		},
	}
	for _, tc := range refused {
		t.Run(tc.name+" and create nothing", func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			body := tc.body()
			body["name"] = templateName()

			// Action
			res := createTemplate(t, tn.Admin, body)

			// Assert
			pam.RequireStatus(t, tc.status, res)
			require.Truef(t, strings.HasPrefix(apierr.Message(res.Body), tc.message), "message: %s", apierr.Message(res.Body))
			require.Empty(t, templateNames(t, tn.Admin, nil))
		})
	}

	t.Run("should refuse a gateway of another organization and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		foreign := pam.NewOfflineGateway(t, other)

		// Action
		res := createTemplate(t, tn.Admin, map[string]any{"name": templateName(), "type": "postgres", "gatewayId": foreign.ID})

		// Assert
		pam.RequireStatus(t, http.StatusNotFound, res)
		require.Equal(t, "Gateway not found in your organization", apierr.Message(res.Body))
		require.Empty(t, templateNames(t, tn.Admin, nil))
	})

	t.Run("should refuse a gateway pool of another organization and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		foreign := newPool(t, other)

		// Action
		res := createTemplate(t, tn.Admin, map[string]any{"name": templateName(), "type": "postgres", "gatewayPoolId": foreign})

		// Assert
		pam.RequireStatus(t, http.StatusNotFound, res)
		require.Equal(t, fmt.Sprintf("Gateway pool with ID %s not found", foreign), apierr.Message(res.Body))
		require.Empty(t, templateNames(t, tn.Admin, nil))
	})

	t.Run("should refuse a rotation interval under an hour and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res := createTemplate(t, tn.Admin, map[string]any{"name": templateName(), "type": "postgres", "settings": map[string]any{
			"rotation": map[string]any{"enabled": true, "intervalSeconds": 60},
		}})

		// Assert
		pam.RequireStatus(t, http.StatusUnprocessableEntity, res)
		require.Empty(t, templateNames(t, tn.Admin, nil))
	})

	t.Run("should refuse a name that is not a slug and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res := createTemplate(t, tn.Admin, map[string]any{"name": "Prod DB", "type": "postgres"})

		// Assert
		pam.RequireStatus(t, http.StatusUnprocessableEntity, res)
		require.Empty(t, templateNames(t, tn.Admin, nil))
	})
}

func TestPamTemplate_List(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should start a new organization with one unused template per account type, named after it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.ListPamAccountTemplatesWithResponse(t.Context(), nil)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		types := map[string]string{}
		for _, tmpl := range res.JSON200.Templates {
			require.Zero(t, tmpl.AccountCount)
			types[tmpl.Name] = tmpl.Type
		}
		require.Equal(t, "postgres", types["postgres"])
		require.Equal(t, "ssh", types["ssh"])
		require.Len(t, types, len(res.JSON200.Templates))
		require.Empty(t, templateNames(t, tn.Admin, nil))
	})

	t.Run("should return only the templates of the type asked for", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		pg, ssh := templateName(), templateName()
		pam.RequireStatus(t, http.StatusOK, createTemplate(t, tn.Admin, map[string]any{"name": pg, "type": "postgres"}))
		pam.RequireStatus(t, http.StatusOK, createTemplate(t, tn.Admin, map[string]any{"name": ssh, "type": "ssh"}))
		kind := api.ListPamAccountTemplatesParamsTypeSsh

		// Action
		got := templateNames(t, tn.Admin, &api.ListPamAccountTemplatesParams{Type: &kind})

		// Assert
		require.Equal(t, []string{ssh}, got)
	})

	t.Run("should return only the templates whose name matches the search", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		pam.RequireStatus(t, http.StatusOK, createTemplate(t, tn.Admin, map[string]any{"name": "billing-db", "type": "postgres"}))
		pam.RequireStatus(t, http.StatusOK, createTemplate(t, tn.Admin, map[string]any{"name": "auth-db", "type": "postgres"}))
		search := "BILL"

		// Action
		got := templateNames(t, tn.Admin, &api.ListPamAccountTemplatesParams{Search: &search})

		// Assert
		require.Equal(t, []string{"billing-db"}, got)
	})

	t.Run("should never return another organization's templates", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		pam.RequireStatus(t, http.StatusOK, createTemplate(t, other.Admin, map[string]any{"name": templateName(), "type": "postgres"}))

		// Action
		got := templateNames(t, tn.Admin, nil)

		// Assert
		require.Empty(t, got)
	})
}

func TestPamTemplate_Get(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should answer not found for another organization's template", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		theirs := pam.NewTemplate(t, other, pam.NewOfflineGateway(t, other))

		// Action
		res, err := tn.Admin.API.GetPamAccountTemplateByIdWithResponse(t.Context(), theirs.ID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusNotFound, res)
		require.Equal(t, fmt.Sprintf("Account template with ID '%s' not found", theirs.ID), apierr.Message(res.Body))
	})
}
