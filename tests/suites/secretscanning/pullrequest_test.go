package secretscanning_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/github"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/secretscanning"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestGitHubPullRequest_Check(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should fail the check without showing the secret when a pull request adds one", func(t *testing.T) {
		t.Parallel()

		// Setup
		pr := newPullRequestWithSecret(t, h.NewTenant(t))

		// Action
		pr.open(t)

		// Assert
		pr.expectCompletedCheck(t)
		check := pr.shownCheck(t)
		require.Equal(t, "failure", check.Conclusion)
		require.Len(t, check.Annotations, 1)
		require.Equal(t, "deploy.env", check.Annotations[0].Path)
		require.Equal(t, 2, check.Annotations[0].StartLine)
		for _, sent := range check.Writes {
			require.NotContains(t, sent, pr.secret, "GitHub was sent the secret")
		}
		require.Equal(t, "unresolved", pr.finding(t).Status)
	})

	t.Run("should pass the check and mark the finding a false positive when someone skips it on GitHub", func(t *testing.T) {
		t.Parallel()

		// Setup
		pr := newPullRequestWithSecret(t, h.NewTenant(t))
		pr.open(t)
		pr.expectCompletedCheck(t)
		failed, found := pr.shownCheck(t), pr.finding(t)
		require.Equal(t, "failure", failed.Conclusion)
		require.Equal(t, "unresolved", found.Status)

		// Action
		pr.pressButton(t, failed, "Skip: False positive")

		// Assert
		pr.expectCompletedCheck(t)
		require.Equal(t, "success", pr.shownCheck(t).Conclusion)
		skipped := pr.finding(t)
		require.Equal(t, found.ID, skipped.ID)
		require.Equal(t, "false-positive", skipped.Status)
		require.Contains(t, skipped.TriageComment, "@octocat")
		require.Contains(t, skipped.TriageComment, fmt.Sprintf("%s#%d", pr.repo, pullRequestNumber))
	})
}

// pullRequest is a pull request whose only commit adds a file with a secret, in a
// repository that a GitHub data source scans.
type pullRequest struct {
	tn           *harness.Tenant
	gh           *github.ControlPlane
	repo         string
	baseSHA      string
	headSHA      string
	secret       string
	installation int64
	dataSourceID uuid.UUID
}

const pullRequestNumber = 7

func newPullRequestWithSecret(t *testing.T, tn *harness.Tenant) *pullRequest {
	t.Helper()
	conn := fixture.NewAppConnection(t, tn, fixture.GitHubRadarAppConnection)
	pr := &pullRequest{
		tn:           tn,
		gh:           github.Open(t, conn.FakenetAdmin(t), conn.Nonce()),
		repo:         "acme/app-" + id.Short(),
		baseSHA:      id.Hex(20),
		headSHA:      id.Hex(20),
		secret:       secretscanning.LeakedToken(),
		installation: github.RadarInstallationID(conn.Nonce()),
	}
	pr.gh.Seed(t, github.RepoAt(pr.repo, "main", pr.baseSHA, nil))
	pr.gh.Seed(t, github.CommitAt(pr.repo, github.CommitDetail{
		Commit:  github.Commit{SHA: pr.headSHA, Message: "Add the deploy settings"},
		Parents: []string{pr.baseSHA},
		Author:  github.CommitAuthor{Name: "Octo Cat", Email: "octocat@acme.test", Date: time.Now()},
		Files:   []github.CommitFile{github.FileAdded("deploy.env", "REGION=us-east-1\nDEPLOY_TOKEN="+pr.secret+"\n")},
	}))

	res, err := tn.Admin.API.CreateGitHubDataSourceWithResponse(t.Context(), api.CreateGitHubDataSourceJSONRequestBody{
		Name:                    "github-" + id.Short(),
		ConnectionId:            conn.ID,
		IsHistoricalScanEnabled: new(false),
		IsScanNewCommitsEnabled: new(true),
	})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "creating the data source returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	pr.dataSourceID = res.JSON200.DataSource.Id
	return pr
}

func (pr *pullRequest) open(t *testing.T) {
	t.Helper()
	repository := pr.repository()
	pr.deliver(t, "pull_request", map[string]any{
		"action":     "opened",
		"number":     pullRequestNumber,
		"repository": repository,
		"pull_request": map[string]any{
			"number": pullRequestNumber,
			"base":   map[string]any{"ref": "main", "sha": pr.baseSHA, "repo": repository},
			"head":   map[string]any{"ref": "deploy", "sha": pr.headSHA, "repo": repository},
		},
	})
}

// pressButton is a person pressing one of the buttons GitHub shows on a check.
func (pr *pullRequest) pressButton(t *testing.T, check github.CheckRun, label string) {
	t.Helper()
	identifier := ""
	for _, action := range check.Actions {
		if action.Label == label {
			identifier = action.Identifier
		}
	}
	require.NotEmptyf(t, identifier, "the check has no %q button: %+v", label, check.Actions)
	pr.deliver(t, "check_run", map[string]any{
		"action":           "requested_action",
		"repository":       pr.repository(),
		"requested_action": map[string]any{"identifier": identifier},
		"check_run": map[string]any{
			"id":          check.ID,
			"name":        check.Name,
			"head_sha":    check.HeadSHA,
			"external_id": check.ExternalID,
			"app":         map[string]any{"id": json.Number(check.AppID)},
		},
	})
}

func (pr *pullRequest) repository() map[string]any {
	return map[string]any{"id": github.RepositoryID(pr.repo), "full_name": pr.repo}
}

// deliver sends a webhook the way GitHub does. The signature is checked over the body as Node
// serializes it again, so the body leaves <, > and & unescaped and ends without a newline.
func (pr *pullRequest) deliver(t *testing.T, event string, payload map[string]any) {
	t.Helper()
	payload["installation"] = map[string]any{"id": pr.installation}
	payload["sender"] = map[string]any{"id": 583231, "login": "octocat"}

	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	require.NoError(t, encoder.Encode(payload))
	body := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	mac := hmac.New(sha256.New, []byte(github.RadarAppWebhookSecret))
	mac.Write(body)

	res, err := pr.tn.Anonymous(t).ReceiveGitHubSecretScanningWebhookWithResponse(t.Context(),
		func(_ context.Context, req *http.Request) error {
			req.Body = io.NopCloser(bytes.NewReader(body))
			req.ContentLength = int64(len(body))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("X-GitHub-Event", event)
			req.Header.Set("X-GitHub-Delivery", uuid.NewString())
			req.Header.Set("X-Hub-Signature-256", "sha256="+hex.EncodeToString(mac.Sum(nil)))
			return nil
		})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "delivering %s: %s", event, apierr.Body(res.Body))
}

// expectCompletedCheck waits for the next check of the pull request to conclude.
func (pr *pullRequest) expectCompletedCheck(t *testing.T) {
	t.Helper()
	pr.gh.ExpectEvent[github.CheckRunCompleted](t, func(e github.CheckRunCompleted) bool {
		return e.Repo == pr.repo && e.HeadSHA == pr.headSHA
	}, fakenet.Within(30*time.Second))
}

// shownCheck is the one check the pull request shows. Its name is what customers require in
// their branch protection rules.
func (pr *pullRequest) shownCheck(t *testing.T) github.CheckRun {
	t.Helper()
	checks := pr.gh.Checks(t, pr.repo, pr.headSHA)
	require.Len(t, checks, 1)
	require.Equal(t, "Infisical Secret Scanning", checks[0].Name)
	return checks[0]
}

func (pr *pullRequest) finding(t *testing.T) secretscanning.Finding {
	t.Helper()
	findings := secretscanning.Findings(t, pr.tn.Admin, pr.dataSourceID)
	require.Len(t, findings, 1)
	return findings[0]
}
