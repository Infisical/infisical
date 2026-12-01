package templates_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func jsonBody(t *testing.T, v any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

func requireStatus(t *testing.T, want int, res api.Responder) {
	t.Helper()
	require.Equalf(t, want, res.Base().StatusCode(), "body: %s", apierr.Body(res.Base().Body))
}

func templateName() string { return "tmpl-" + id.Short() + id.Short() }

type templateView struct {
	ID            uuid.UUID      `json:"id"`
	Name          string         `json:"name"`
	Description   *string        `json:"description"`
	Type          string         `json:"type"`
	Policies      map[string]any `json:"policies"`
	Settings      map[string]any `json:"settings"`
	GatewayID     *uuid.UUID     `json:"gatewayId"`
	GatewayPoolID *uuid.UUID     `json:"gatewayPoolId"`
	AccountCount  int            `json:"accountCount"`
}

func createTemplate(t *testing.T, p *harness.Principal, body map[string]any) *api.CreatePamAccountTemplateResponse {
	t.Helper()
	res, err := p.API.CreatePamAccountTemplateWithBodyWithResponse(t.Context(), "application/json", jsonBody(t, body))
	require.NoError(t, err)
	return res
}

func updateTemplate(t *testing.T, p *harness.Principal, templateID uuid.UUID, body map[string]any) *api.UpdatePamAccountTemplateResponse {
	t.Helper()
	res, err := p.API.UpdatePamAccountTemplateWithBodyWithResponse(t.Context(), templateID, "application/json", jsonBody(t, body))
	require.NoError(t, err)
	return res
}

func getTemplate(t *testing.T, p *harness.Principal, templateID uuid.UUID) templateView {
	t.Helper()
	res, err := p.API.GetPamAccountTemplateByIdWithResponse(t.Context(), templateID)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
	var v struct {
		Template templateView `json:"template"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &v))
	return v.Template
}

// templateNames skips the seeded per-type templates, each named after its type.
func templateNames(t *testing.T, p *harness.Principal, params *api.ListPamAccountTemplatesParams) []string {
	t.Helper()
	res, err := p.API.ListPamAccountTemplatesWithResponse(t.Context(), params)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
	names := []string{}
	for _, tmpl := range res.JSON200.Templates {
		if tmpl.Name != tmpl.Type {
			names = append(names, tmpl.Name)
		}
	}
	return names
}

func pamMember(t *testing.T, tn *harness.Tenant, role api.AddPamProductIdentityMemberJSONBodyRole) *harness.Principal {
	t.Helper()
	p := tn.NewMachineIdentity(t)
	res, err := tn.Admin.API.AddPamProductIdentityMemberWithResponse(t.Context(), p.ID,
		api.AddPamProductIdentityMemberJSONRequestBody{Role: role})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
	return p
}

func newPool(t *testing.T, tn *harness.Tenant) uuid.UUID {
	t.Helper()
	res, err := tn.Admin.API.CreateGatewayPoolWithResponse(t.Context(),
		api.CreateGatewayPoolJSONRequestBody{Name: "pool-" + id.Short() + id.Short()})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
	return res.JSON200.Id
}

type accountTemplateView struct {
	TemplateID       uuid.UUID      `json:"templateId"`
	TemplateName     string         `json:"templateName"`
	TemplatePolicies map[string]any `json:"templatePolicies"`
	TemplateSettings map[string]any `json:"templateSettings"`
}

func accountTemplate(t *testing.T, tn *harness.Tenant, accountID uuid.UUID) accountTemplateView {
	t.Helper()
	res, err := tn.Admin.API.GetPamAccountWithResponse(t.Context(), accountID)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res)
	var v struct {
		Account accountTemplateView `json:"account"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &v))
	return v.Account
}
