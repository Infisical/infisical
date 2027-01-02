package models_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
)

var sha = strings.Repeat("a", 40)

func body(t *testing.T, payload map[string]any) []byte {
	t.Helper()
	raw, err := json.Marshal(payload)
	require.NoError(t, err)
	return raw
}

func push(overrides map[string]any) map[string]any {
	payload := map[string]any{
		"ref":          "refs/heads/main",
		"after":        sha,
		"repository":   map[string]any{"full_name": "acme/infra"},
		"installation": map[string]any{"id": 4242},
		"head_commit":  map[string]any{"message": "add bucket\n\ndetails"},
		"commits":      []any{map[string]any{"added": []string{"envs/dev/main.tf"}, "modified": []string{"README.md"}, "removed": []string{}}},
	}
	for key, value := range overrides {
		if value == nil {
			delete(payload, key)
			continue
		}
		payload[key] = value
	}
	return payload
}

func pullRequest(headRepo any, action string) map[string]any {
	return map[string]any{
		"action":       action,
		"number":       7,
		"repository":   map[string]any{"full_name": "acme/infra"},
		"installation": map[string]any{"id": 4242},
		"pull_request": map[string]any{
			"title": "PR 7",
			"base":  map[string]any{"ref": "main", "repo": map[string]any{"full_name": "acme/infra"}},
			"head":  map[string]any{"ref": "feature", "sha": sha, "repo": headRepo},
		},
	}
}

func TestParseGitHubEventReadsABranchPushWithThePathsItsCommitsTouched(t *testing.T) {
	event := models.ParseGitHubEvent("push", body(t, push(nil)))

	assert.Equal(t, &models.VcsEvent{
		Kind: models.VcsEventPush, InstallationID: "4242", Repository: "acme/infra", Branch: "main", CommitSha: sha,
		Message: "add bucket\n\ndetails", ChangedPaths: []string{"envs/dev/main.tf", "README.md"},
	}, event)
}

func TestParseGitHubEventReportsUnknownPathsWhenThePushHoldsAsManyCommitsAsGitHubLists(t *testing.T) {
	commits := make([]any, 20)
	for i := range commits {
		commits[i] = map[string]any{"modified": []string{"a.tf"}}
	}

	event := models.ParseGitHubEvent("push", body(t, push(map[string]any{"commits": commits})))

	require.NotNil(t, event)
	assert.Equal(t, models.VcsEventPush, event.Kind)
	assert.Nil(t, event.ChangedPaths)
}

func TestParseGitHubEventIgnoresPushesThatStartNothing(t *testing.T) {
	cases := map[string]map[string]any{
		"a tag":                          push(map[string]any{"ref": "refs/tags/v1"}),
		"a deleted branch":               push(map[string]any{"deleted": true}),
		"a commit id that is not a hash": push(map[string]any{"after": "main/../../x"}),
		"no app installation":            push(map[string]any{"installation": nil}),
	}
	for name, payload := range cases {
		t.Run(name, func(t *testing.T) {
			assert.Nil(t, models.ParseGitHubEvent("push", body(t, payload)))
		})
	}
}

func TestParseGitHubEventMarksAPullRequestFromAnotherOrADeletedRepositoryAsAFork(t *testing.T) {
	same := models.ParseGitHubEvent("pull_request", body(t, pullRequest(map[string]any{"full_name": "Acme/Infra"}, "opened")))
	fork := models.ParseGitHubEvent("pull_request", body(t, pullRequest(map[string]any{"full_name": "mallory/infra"}, "opened")))
	deleted := models.ParseGitHubEvent("pull_request", body(t, pullRequest(nil, "opened")))

	require.NotNil(t, same)
	assert.Equal(t, models.VcsEventPullRequest, same.Kind)
	assert.Equal(t, 7, same.Number)
	assert.Equal(t, sha, same.HeadSha)
	assert.False(t, same.IsFromFork)
	require.NotNil(t, fork)
	assert.True(t, fork.IsFromFork)
	require.NotNil(t, deleted)
	assert.True(t, deleted.IsFromFork)
}

func TestParseGitHubEventIgnoresActionsThatChangeNoCodeOtherEventsAndUnreadableBodies(t *testing.T) {
	assert.Nil(t, models.ParseGitHubEvent("pull_request", body(t, pullRequest(map[string]any{"full_name": "acme/infra"}, "closed"))))
	assert.Nil(t, models.ParseGitHubEvent("issues", body(t, push(nil))))
	assert.Nil(t, models.ParseGitHubEvent("", body(t, push(nil))))
	assert.Nil(t, models.ParseGitHubEvent("push", []byte("{not json")))
}
