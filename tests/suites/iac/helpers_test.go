package iac_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/github"
	"github.com/Infisical/infisical/tests/fixture"
	fixturepam "github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const (
	roleOperator = "iac-operator"
	roleViewer   = "viewer"

	jobTokenHeader = "x-infisical-iac-job-token"
	branch         = "main"
)

// workspace is an Infrastructure Management project that tracks a repository on the
// fake GitHub and runs on a gateway the test plays over the API.
type workspace struct {
	tn         *harness.Tenant
	project    *fixture.Project
	gh         *github.ControlPlane
	repo       string
	head       string
	gateway    *api.ClientWithResponses
	connection uuid.UUID
	appConn    string
}

func commitSHA(t *testing.T) string {
	t.Helper()
	raw := make([]byte, 20)
	_, err := rand.Read(raw)
	require.NoError(t, err)
	return hex.EncodeToString(raw)
}

// iacGateway enrolls a gateway that reports it can run infrastructure-as-code jobs.
func iacGateway(t *testing.T, tn *harness.Tenant, capabilities map[string]any) fixturepam.ConnectedGateway {
	t.Helper()
	gw := fixturepam.NewConnectedGateway(t, tn)
	_, err := gw.API.GatewayHeartbeatWithBodyWithResponse(t.Context(), "application/json",
		fixturepam.JSONBody(t, map[string]any{"capabilities": capabilities}))
	require.NoError(t, err)
	return gw
}

func newWorkspace(t *testing.T, tn *harness.Tenant) *workspace {
	t.Helper()
	ws := &workspace{
		tn:      tn,
		project: fixture.NewProject(t, tn, fixture.WithProjectType("infra-management")),
		repo:    "acme/infra-" + id.Short(),
		head:    commitSHA(t),
	}

	conn := fixture.NewAppConnection(t, tn, fixture.GitHubPATAppConnection)
	ws.appConn = conn.ID.String()
	ws.gh = github.Open(t, conn.FakenetAdmin(t), conn.Nonce())
	ws.gh.Seed(t, github.RepoAt(ws.repo, branch, ws.head, map[string]string{
		"main.tf": "resource \"null_resource\" \"example\" {}\n",
	}))

	gw := iacGateway(t, tn, map[string]any{"iacRuns": true})
	ws.gateway = gw.API
	gatewayID := gw.ID.String()
	updated, err := tn.Admin.API.UpdateIacWorkspaceWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
		fixturepam.JSONBody(t, map[string]any{"gatewayId": gatewayID}))
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, updated.StatusCode(), "choosing the executor: %s", apierr.Body(updated.Body))

	saved, err := tn.Admin.API.SaveIacVcsConnectionWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
		fixturepam.JSONBody(t, map[string]any{"appConnectionId": conn.ID, "repository": ws.repo, "branch": branch}))
	require.NoError(t, err)
	require.NotNilf(t, saved.JSON200, "connecting the repository returned %d: %s", saved.StatusCode(), apierr.Body(saved.Body))
	ws.connection = uuid.MustParse(saved.JSON200.Connection.Id)
	return ws
}

func (ws *workspace) startRun(t *testing.T, as *harness.Principal, kind string) (int, []byte, string) {
	t.Helper()
	res, err := as.API.CreateIacRunWithBodyWithResponse(t.Context(), ws.project.ID, "application/json",
		fixturepam.JSONBody(t, map[string]any{"kind": kind}))
	require.NoError(t, err)
	if res.JSON200 == nil {
		return res.StatusCode(), res.Body, ""
	}
	return res.StatusCode(), res.Body, res.JSON200.Run.Id
}

func (ws *workspace) mustStartRun(t *testing.T, as *harness.Principal, kind string) uuid.UUID {
	t.Helper()
	status, body, runID := ws.startRun(t, as, kind)
	require.Equalf(t, http.StatusOK, status, "starting a run: %s", apierr.Body(body))
	return uuid.MustParse(runID)
}

func (ws *workspace) runStatus(t *testing.T, runID uuid.UUID) string {
	t.Helper()
	res, err := ws.tn.Admin.API.GetIacRunWithResponse(t.Context(), ws.project.ID, runID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the run returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return string(res.JSON200.Run.Status)
}

func (ws *workspace) runCount(t *testing.T) int {
	t.Helper()
	res, err := ws.tn.Admin.API.ListIacRunsWithResponse(t.Context(), ws.project.ID, nil)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing runs returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return int(res.JSON200.TotalCount)
}

func (ws *workspace) stateVersions(t *testing.T) int {
	t.Helper()
	res, err := ws.tn.Admin.API.ListIacStateVersionsWithResponse(t.Context(), ws.project.ID, nil)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing state versions returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return int(res.JSON200.TotalCount)
}

// job is a claimed job, played the way the run container would.
type job struct {
	api   *api.ClientWithResponses
	token string
	id    string
	runID string
	kind  string
}

func withJobToken(token string) api.ClientOption {
	return api.WithRequestEditorFn(func(_ context.Context, req *http.Request) error {
		req.Header.Set(jobTokenHeader, token)
		return nil
	})
}

// claim takes the next job as the gateway. The claim is a long poll, so a job that is
// queued is returned by the first call.
func (ws *workspace) claim(t *testing.T) job {
	t.Helper()
	return claimAs(t, ws.tn, ws.gateway)
}

func claimAs(t *testing.T, tn *harness.Tenant, gateway *api.ClientWithResponses) job {
	t.Helper()
	res, err := gateway.ClaimIacJobWithResponse(t.Context())
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "claiming a job returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	require.NotNil(t, res.JSON200.Job, "no job was waiting for this gateway")
	claimed := res.JSON200.Job
	return job{
		api:   tn.Anonymous(t, withJobToken(claimed.Token)),
		token: claimed.Token,
		id:    claimed.Spec.JobId,
		runID: claimed.Spec.RunId,
		kind:  string(claimed.Spec.Type),
	}
}

func planJSON(t *testing.T) []byte {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"format_version": "1.2",
		"variables":      map[string]any{"db_password": map[string]any{"value": "hunter2-variable"}},
		"prior_state":    map[string]any{"values": map[string]any{"secret": "hunter2-prior-state"}},
		"resource_changes": []any{map[string]any{
			"address": "null_resource.example",
			"type":    "null_resource",
			"name":    "example",
			"change": map[string]any{
				"actions":         []string{"create"},
				"before":          nil,
				"after":           map[string]any{"name": "example", "password": "hunter2-attribute"},
				"after_sensitive": map[string]any{"password": true},
			},
		}},
	})
	require.NoError(t, err)
	return raw
}

func (j job) uploadPlan(t *testing.T) {
	t.Helper()
	j.uploadPlanJSON(t, planJSON(t))
}

func (j job) uploadPlanJSON(t *testing.T, plan []byte) {
	t.Helper()
	res, err := j.api.UploadIacJobPlanWithBodyWithResponse(t.Context(), "application/json",
		fixturepam.JSONBody(t, map[string]any{
			"planFile": base64.StdEncoding.EncodeToString([]byte("binary plan of " + j.runID)),
			"planJson": base64.StdEncoding.EncodeToString(plan),
		}))
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "uploading the plan: %s", apierr.Body(res.Body))
}

func (j job) finish(t *testing.T, exitCode int) {
	t.Helper()
	res, err := j.api.ReportIacJobResultWithBodyWithResponse(t.Context(), "application/json",
		fixturepam.JSONBody(t, map[string]any{"exitCode": exitCode}))
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "reporting the result: %s", apierr.Body(res.Body))
}

func stateDocument(t *testing.T, serial int) []byte {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"version":           4,
		"terraform_version": "1.10.6",
		"serial":            serial,
		"lineage":           "5d0bb1a4-6a0c-4c1b-9d4e-2f1f3c7c9a10",
		"outputs":           map[string]any{},
		"resources": []any{map[string]any{
			"mode": "managed", "type": "null_resource", "name": "example",
			"provider":  "provider[\"registry.opentofu.org/hashicorp/null\"]",
			"instances": []any{map[string]any{"attributes": map[string]any{"id": "1234"}}},
		}},
	})
	require.NoError(t, err)
	return raw
}

func (j job) writeState(t *testing.T, state []byte) *api.WriteIacJobStateResponse {
	t.Helper()
	res, err := j.api.WriteIacJobStateWithBodyWithResponse(t.Context(), nil, "application/octet-stream", bytes.NewReader(state))
	require.NoError(t, err)
	return res
}

// planned starts a run as the tenant's admin and plays its plan job to the end.
func (ws *workspace) planned(t *testing.T, kind string) uuid.UUID {
	t.Helper()
	runID := ws.mustStartRun(t, ws.tn.Admin, kind)
	plan := ws.claim(t)
	require.Equal(t, runID.String(), plan.runID)
	plan.uploadPlan(t)
	plan.finish(t, 0)
	return runID
}

func (ws *workspace) hookSecret(t *testing.T) string {
	t.Helper()
	repo := ws.gh.Repository(t, ws.repo)
	require.NotNil(t, repo)
	require.Len(t, repo.Hooks, 1, "Infisical did not register exactly one webhook on the repository")
	return repo.Hooks[0].Secret
}

func sign(secret string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

// deliver sends a webhook the way GitHub does: the raw body, the event name and a
// signature over the body.
func (ws *workspace) deliver(t *testing.T, event, signature string, payload any) *api.ReceiveIacGitHubWebhookResponse {
	t.Helper()
	body, err := json.Marshal(payload)
	require.NoError(t, err)
	if signature == "" {
		signature = sign(ws.hookSecret(t), body)
	}
	res, err := ws.tn.Anonymous(t).ReceiveIacGitHubWebhookWithBodyWithResponse(t.Context(), ws.connection,
		"application/json", bytes.NewReader(body), func(_ context.Context, req *http.Request) error {
			req.Header.Set("X-GitHub-Event", event)
			req.Header.Set("X-Hub-Signature-256", signature)
			return nil
		})
	require.NoError(t, err)
	return res
}

func (ws *workspace) pushPayload(sha string) map[string]any {
	return map[string]any{
		"ref":         "refs/heads/" + branch,
		"after":       sha,
		"repository":  map[string]any{"full_name": ws.repo},
		"head_commit": map[string]any{"message": "Add a queue"},
		"commits":     []any{map[string]any{"modified": []string{"main.tf"}}},
	}
}

func (ws *workspace) pullRequestPayload(number int, sha, headRepo string) map[string]any {
	return map[string]any{
		"action":     "opened",
		"number":     number,
		"repository": map[string]any{"full_name": ws.repo},
		"pull_request": map[string]any{
			"title": "Add a queue",
			"base":  map[string]any{"ref": branch, "repo": map[string]any{"full_name": ws.repo}},
			"head":  map[string]any{"ref": "feature", "sha": sha, "repo": map[string]any{"full_name": headRepo}},
		},
	}
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	raw, err := json.Marshal(value)
	require.NoError(t, err)
	return raw
}
