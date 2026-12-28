package fixture

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/harness/infisical"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// WorkflowIntegration is a row of the organization's workflow integration list, which
// holds pending Microsoft Teams integrations that the Teams list leaves out.
type WorkflowIntegration struct {
	ID          string `json:"id"`
	Slug        string `json:"slug"`
	Integration string `json:"integration"`
	Status      string `json:"status"`
}

// WorkflowIntegrations lists every workflow integration of the tenant.
func WorkflowIntegrations(tt *testing.T, tn *harness.Tenant) []WorkflowIntegration {
	tt.Helper()
	res, err := tn.Admin.API.ListWorkflowIntegrationsWithResponse(tt.Context())
	require.NoError(tt, err)
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "listing workflow integrations: %s", apierr.Body(res.Body))
	out := []WorkflowIntegration{}
	for _, w := range *res.JSON200 {
		status := ""
		if w.Status != nil {
			status = *w.Status
		}
		out = append(out, WorkflowIntegration{ID: w.Id.String(), Slug: w.Slug, Integration: w.Integration, Status: status})
	}
	return out
}

// WorkflowIntegrationBySlug is the tenant's integration with that slug, or nil.
func WorkflowIntegrationBySlug(tt *testing.T, tn *harness.Tenant, slug string) *WorkflowIntegration {
	tt.Helper()
	for _, w := range WorkflowIntegrations(tt, tn) {
		if w.Slug == slug {
			return &w
		}
	}
	return nil
}

// InstallSlack installs a Slack workspace under slug the way a browser does and returns
// the integration id. code is the fake workspace's (slack.ControlPlane.Code).
func InstallSlack(tt *testing.T, tn *harness.Tenant, slug, code string) uuid.UUID {
	tt.Helper()
	res := SlackRedirectBack(tt, tn, SlackInstallURL(tt, tn, slug), code)
	require.Equalf(tt, http.StatusFound, res.StatusCode(), "installing Slack: %s", apierr.Body(res.Body))
	created := WorkflowIntegrationBySlug(tt, tn, slug)
	require.NotNilf(tt, created, "no integration named %s after the install", slug)
	return uuid.MustParse(created.ID)
}

// SlackInstallURL asks, as the tenant's admin, for the URL that sends the browser to Slack.
func SlackInstallURL(tt *testing.T, tn *harness.Tenant, slug string) string {
	tt.Helper()
	res, err := tn.Admin.API.GetSlackInstallUrlWithResponse(tt.Context(), &api.GetSlackInstallUrlParams{Slug: slug})
	require.NoError(tt, err)
	require.Equalf(tt, http.StatusOK, res.StatusCode(), "getting the install URL: %s", apierr.Body(res.Body))
	// The route answers with the bare URL as text/plain, which the client leaves undecoded.
	return string(res.Body)
}

// SlackRedirectBack sends the browser back from Slack with code, the way Slack does after
// the user approves the install, without following the redirect Infisical answers with.
func SlackRedirectBack(tt *testing.T, tn *harness.Tenant, install, code string) *api.HandleSlackOAuthCallbackResponse {
	tt.Helper()
	u, err := url.Parse(install)
	require.NoError(tt, err)
	state := u.Query().Get("state")
	require.NotEmptyf(tt, state, "the install URL carried no state: %s", install)
	res, err := tn.Anonymous(tt, infisical.NoRedirects()).HandleSlackOAuthCallbackWithResponse(tt.Context(),
		&api.HandleSlackOAuthCallbackParams{Code: &code, State: &state})
	require.NoError(tt, err)
	return res
}
