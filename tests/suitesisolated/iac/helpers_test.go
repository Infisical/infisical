package iac_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/aws"
	"github.com/Infisical/infisical/tests/fakes/github"
	"github.com/Infisical/infisical/tests/fixture"
	fixturepam "github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const (
	jobTokenHeader = "x-infisical-iac-job-token"
	branch         = "main"
	roleName       = "infisical-iac"
)

// iacProject is an Infrastructure Management project with one stack, a repository on the
// fake GitHub and a gateway the test plays over the API.
type iacProject struct {
	tn      *harness.Tenant
	project *fixture.Project
	gateway *api.ClientWithResponses
	stackID uuid.UUID
}

func newIacProject(t *testing.T, tn *harness.Tenant) *iacProject {
	t.Helper()
	proj := &iacProject{tn: tn, project: fixture.NewProject(t, tn, fixture.WithProjectType("infra-management"))}
	raw := make([]byte, 20)
	_, err := rand.Read(raw)
	require.NoError(t, err)
	repo := "acme/infra-" + id.Short()
	conn := fixture.NewAppConnection(t, tn, fixture.GitHubIacAppConnectionWith(
		github.RepoAt(repo, branch, hex.EncodeToString(raw), map[string]string{"main.tf": "# empty\n"})))

	gw := fixturepam.NewConnectedGateway(t, tn)
	_, err = gw.API.GatewayHeartbeatWithBodyWithResponse(t.Context(), "application/json",
		fixturepam.JSONBody(t, map[string]any{"capabilities": map[string]any{"iacRuns": true}}))
	require.NoError(t, err)
	proj.gateway = gw.API
	updated, err := tn.Admin.API.UpdateIacSettingsWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
		fixturepam.JSONBody(t, map[string]any{"gatewayId": gw.ID.String()}))
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, updated.StatusCode(), "choosing the executor: %s", apierr.Body(updated.Body))
	saved, err := tn.Admin.API.SaveIacVcsConnectionWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
		fixturepam.JSONBody(t, map[string]any{"appConnectionId": conn.ID, "repository": repo, "branch": branch}))
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, saved.StatusCode(), "connecting the repository: %s", apierr.Body(saved.Body))
	stack, err := tn.Admin.API.CreateIacStackWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
		fixturepam.JSONBody(t, map[string]any{"name": "default"}))
	require.NoError(t, err)
	require.NotNilf(t, stack.JSON200, "creating the stack returned %d: %s", stack.StatusCode(), apierr.Body(stack.Body))
	proj.stackID = uuid.MustParse(stack.JSON200.Stack.Id)
	return proj
}

// planJobVariables starts a run and reads the variables its plan job is handed, the way
// the run container does.
func (proj *iacProject) planJobVariables(t *testing.T) (int, []byte, map[string]string) {
	t.Helper()
	run, err := proj.tn.Admin.API.CreateIacRunWithBodyWithResponse(t.Context(), proj.project.ID, proj.stackID, "application/json",
		fixturepam.JSONBody(t, map[string]any{"kind": "plan-and-apply"}))
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, run.StatusCode(), "starting a run: %s", apierr.Body(run.Body))
	claimed, err := proj.gateway.ClaimIacJobWithResponse(t.Context())
	require.NoError(t, err)
	require.NotNilf(t, claimed.JSON200, "claiming a job returned %d: %s", claimed.StatusCode(), apierr.Body(claimed.Body))
	require.NotNil(t, claimed.JSON200.Job, "no job was waiting for this gateway")
	token := claimed.JSON200.Job.Token
	job := proj.tn.Anonymous(t, api.WithRequestEditorFn(func(_ context.Context, req *http.Request) error {
		req.Header.Set(jobTokenHeader, token)
		return nil
	}))
	res, err := job.ListIacJobVariablesWithResponse(t.Context())
	require.NoError(t, err)
	env := map[string]string{}
	if res.JSON200 != nil {
		for _, variable := range res.JSON200.Variables {
			if variable.Category == "env" {
				env[variable.Key] = variable.Value
			}
		}
	}
	return res.StatusCode(), res.Body, env
}

// roleConnection is an AWS App Connection that assumes a role in a customer's account,
// which trusts Infisical's account with the organization's ID as the external ID.
func roleConnection(t *testing.T, tn *harness.Tenant) (connectionID, roleArn, account string) {
	t.Helper()
	account = id.Nonce()
	trustExternalID(t, tn, account, tn.OrgID.String())
	roleArn = aws.RoleArn(account, roleName)
	res, err := tn.Admin.API.CreateAwsAppConnectionWithBodyWithResponse(t.Context(), "application/json",
		fixturepam.JSONBody(t, map[string]any{
			"name":        "aws-" + id.Short(),
			"method":      "assume-role",
			"credentials": map[string]string{"roleArn": roleArn},
		}))
	require.NoError(t, err)
	var out struct {
		AppConnection struct {
			ID string `json:"id"`
		} `json:"appConnection"`
	}
	require.Equalf(t, http.StatusOK, res.StatusCode(), "creating the connection: %s", apierr.Body(res.Body))
	require.NoError(t, json.Unmarshal(res.Body, &out))
	return out.AppConnection.ID, roleArn, account
}

// trustExternalID sets the role's trust policy, as a customer editing it in their account does.
func trustExternalID(t *testing.T, tn *harness.Tenant, account, externalID string) {
	t.Helper()
	aws.Open(t, fixture.FakenetAdmin(t, tn), account).Seed(t,
		aws.SeedRole(account, roleName, aws.TrustPolicy(aws.AccountID(instanceKey), externalID)))
}

// infisicalSTS is what Infisical's own credential asked STS for. Call it before the
// action, so no AssumeRole the action makes is missed.
func infisicalSTS(t *testing.T, tn *harness.Tenant) *fakenet.Events {
	t.Helper()
	admin := fixture.FakenetAdmin(t, tn)
	fakenet.Track(t, admin, aws.STS.Host(), instanceKey)
	return fakenet.OpenEvents(admin, aws.STS.Host(), instanceKey)
}

func credentialsBody(t *testing.T, connectionID string, planConnectionID *string) *bytes.Reader {
	t.Helper()
	return fixturepam.JSONBody(t, map[string]any{
		"appConnectionId":        connectionID,
		"planAppConnectionId":    planConnectionID,
		"region":                 aws.Region,
		"sessionDurationSeconds": 3600,
	})
}
