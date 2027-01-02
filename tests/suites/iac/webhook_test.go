package iac_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/github"
	"github.com/Infisical/infisical/tests/fixture"
	fixturepam "github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestIacGitHubWebhook(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should queue a run for a signed push to the tracked branch", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)

		// Action
		res := proj.deliver(t, "push", "", proj.pushPayload(proj.head))

		// Assert
		require.NotNilf(t, res.JSON200, "the webhook returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Len(t, res.JSON200.RunIds, 1, "the push queued no run")
		plan := proj.claim(t)
		require.Equal(t, res.JSON200.RunIds[0], plan.runID)
		source, err := plan.api.GetIacJobSourceWithResponse(t.Context())
		require.NoError(t, err)
		require.NotNilf(t, source.JSON200, "reading the source returned %d: %s", source.StatusCode(), apierr.Body(source.Body))
		require.Equal(t, github.ArchiveURL(proj.repo, proj.head), source.JSON200.Url)
		require.Equal(t, 1, proj.gh.Received(t, "GET", "/repos/"+proj.repo+"/tarball/"+proj.head),
			"the source was not fetched at the pushed commit")
	})

	t.Run("should queue a run in each project that tracks the pushed repository and watches a changed path", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		track := func(paths []string) *iacProject {
			other := &iacProject{tn: tn, project: fixture.NewProject(t, tn, fixture.WithProjectType("infra-management"))}
			gatewayID := iacGateway(t, tn, map[string]any{"iacRuns": true}).ID.String()
			assigned, err := tn.Admin.API.UpdateIacSettingsWithBodyWithResponse(t.Context(), other.project.ID, "application/json",
				fixturepam.JSONBody(t, map[string]any{"gatewayId": gatewayID}))
			require.NoError(t, err)
			require.Equalf(t, http.StatusOK, assigned.StatusCode(), "choosing the executor: %s", apierr.Body(assigned.Body))
			saved, err := tn.Admin.API.SaveIacVcsConnectionWithBodyWithResponse(t.Context(), other.project.ID, "application/json",
				fixturepam.JSONBody(t, map[string]any{
					"appConnectionId": proj.appConn, "repository": proj.repo, "branch": branch,
				}))
			require.NoError(t, err)
			require.Equalf(t, http.StatusOK, saved.StatusCode(), "tracking the repository again: %s", apierr.Body(saved.Body))
			other.stackID = other.newStack(t, map[string]any{"name": "default", "triggerPaths": paths})
			return other
		}
		sibling := track([]string{})
		elsewhere := track([]string{"envs/staging"})

		// Action
		res := proj.deliver(t, "push", "", proj.pushPayload(proj.head))

		// Assert
		require.NotNilf(t, res.JSON200, "the webhook returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Len(t, res.JSON200.RunIds, 2)
		require.Equal(t, 1, proj.runCount(t))
		require.Equal(t, 1, sibling.runCount(t))
		require.Zero(t, elsewhere.runCount(t), "a project that watches no changed path ran")
	})

	t.Run("should refuse a push whose signature does not match", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		payload := proj.pushPayload(proj.head)

		// Action
		wrongKey := proj.deliver(t, "push", sign("not-the-secret", []byte(`{}`)), payload)
		unsigned := proj.deliver(t, "push", "sha256=", payload)

		// Assert
		require.Equal(t, http.StatusUnauthorized, wrongKey.StatusCode())
		require.Equal(t, http.StatusUnauthorized, unsigned.StatusCode())
		require.Zero(t, proj.runCount(t), "a run was queued for a webhook that was refused")
	})

	t.Run("should run the head of the branch for a push that a later commit has replaced", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)

		// Action
		res := proj.deliver(t, "push", "", proj.pushPayload(commitSHA(t)))

		// Assert
		require.NotNilf(t, res.JSON200, "the webhook returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Len(t, res.JSON200.RunIds, 1, "the watched change was left unplanned")
		run, err := tn.Admin.API.GetIacRunWithResponse(t.Context(), proj.project.ID, proj.stackID, uuid.MustParse(res.JSON200.RunIds[0]))
		require.NoError(t, err)
		require.NotNilf(t, run.JSON200, "reading the run returned %d: %s", run.StatusCode(), apierr.Body(run.Body))
		require.Equal(t, proj.head, run.JSON200.Run.CommitSha, "a superseded commit was queued instead of the head")
	})

	t.Run("should queue one run when GitHub delivers the same push twice", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		first := proj.deliver(t, "push", "", proj.pushPayload(proj.head))
		require.NotNilf(t, first.JSON200, "the webhook returned %d: %s", first.StatusCode(), apierr.Body(first.Body))

		// Action
		second := proj.deliver(t, "push", "", proj.pushPayload(proj.head))

		// Assert
		require.NotNilf(t, second.JSON200, "the webhook returned %d: %s", second.StatusCode(), apierr.Body(second.Body))
		require.Equal(t, 1, proj.runCount(t))
	})

	t.Run("should queue nothing for a pull request from a fork", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)

		// Action
		res := proj.deliver(t, "pull_request", "", proj.pullRequestPayload(7, commitSHA(t), "mallory/infra"))

		// Assert
		require.NotNilf(t, res.JSON200, "the webhook returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Empty(t, res.JSON200.RunIds)
		require.Zero(t, proj.runCount(t), "a fork's code was queued to run")
	})

	t.Run("should queue nothing for an event of a commit that is no longer the pull request's head", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		head := commitSHA(t)
		proj.gh.Seed(t, github.PullRequestAt(proj.repo, 7, head))
		res := proj.deliver(t, "pull_request", "", proj.pullRequestPayload(7, head, proj.repo))
		require.NotNilf(t, res.JSON200, "the webhook returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Len(t, res.JSON200.RunIds, 1, "the pull request's head queued no plan")
		headPlan := uuid.MustParse(res.JSON200.RunIds[0])

		// Action
		res = proj.deliver(t, "pull_request", "", proj.pullRequestPayload(7, commitSHA(t), proj.repo))

		// Assert
		require.NotNilf(t, res.JSON200, "the webhook returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Empty(t, res.JSON200.RunIds, "a late event for an older commit queued a plan")
		require.Equal(t, "pending", proj.runStatus(t, headPlan),
			"a late event for an older commit canceled the head's plan")
	})

	t.Run("should report a pull request's speculative plan on the commit and the pull request", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		sha := commitSHA(t)
		proj.gh.Seed(t, github.PullRequestAt(proj.repo, 7, sha))
		res := proj.deliver(t, "pull_request", "", proj.pullRequestPayload(7, sha, proj.repo))
		require.NotNilf(t, res.JSON200, "the webhook returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Len(t, res.JSON200.RunIds, 1, "the pull request queued no plan")
		plan := proj.claim(t)

		// Action
		plan.uploadPlan(t)
		plan.finish(t, 0)

		// Assert
		require.Equal(t, "planned-and-finished", proj.runStatus(t, uuid.MustParse(res.JSON200.RunIds[0])))
		status := proj.gh.ExpectEvent[github.CommitStatusSet](t, func(e github.CommitStatusSet) bool {
			return e.State == "success"
		})
		require.Equal(t, sha, status.SHA)
		require.Equal(t, "infisical/iac/"+proj.project.ID, status.Context)
		require.Contains(t, status.Description, "1 to add")
		comment := proj.gh.ExpectEvent[github.CommentEdited](t, func(e github.CommentEdited) bool {
			return strings.Contains(e.Body, "Planned")
		})
		require.Equal(t, 7, comment.Number)
		require.Contains(t, comment.Body, "| `default` | Planned | 1 | 0 | 0 |", "the comment does not summarise the plan")
		require.Contains(t, comment.Body, "+ null_resource.example", "the comment does not list the planned resource")
		require.NotContains(t, comment.Body, "hunter2")
		require.Len(t, proj.gh.Repository(t, proj.repo).Comments, 1, "each report added a comment instead of editing the first")
	})

	t.Run("should keep a pull request's status on its plan when a push of the same commit waits for confirmation", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		proj.gh.Seed(t, github.PullRequestAt(proj.repo, 7, proj.head))
		opened := proj.deliver(t, "pull_request", "", proj.pullRequestPayload(7, proj.head, proj.repo))
		require.NotNilf(t, opened.JSON200, "the webhook returned %d: %s", opened.StatusCode(), apierr.Body(opened.Body))
		require.Len(t, opened.JSON200.RunIds, 1, "the pull request queued no plan")
		plan := proj.claim(t)
		plan.uploadPlan(t)
		plan.finish(t, 0)
		pushed := proj.deliver(t, "push", "", proj.pushPayload(proj.head))
		require.NotNilf(t, pushed.JSON200, "the webhook returned %d: %s", pushed.StatusCode(), apierr.Body(pushed.Body))
		require.Len(t, pushed.JSON200.RunIds, 1, "the push queued no run")
		apply := proj.claim(t)
		apply.uploadPlan(t)

		// Action
		apply.finish(t, 0)

		// Assert
		require.Equal(t, "needs-confirmation", proj.runStatus(t, uuid.MustParse(pushed.JSON200.RunIds[0])))
		statuses := proj.gh.Repository(t, proj.repo).Statuses
		require.NotEmpty(t, statuses)
		latest := statuses[len(statuses)-1]
		require.Equal(t, "success", latest.State, "the push's run replaced the pull request's plan in the status: %s", latest.Description)
		require.Contains(t, latest.Description, "Plan finished")
	})

	t.Run("should report every stack's plan of a pull request in one status and one comment", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		proj.newStack(t, map[string]any{"name": "second"})
		sha := commitSHA(t)
		proj.gh.Seed(t, github.PullRequestAt(proj.repo, 7, sha))
		res := proj.deliver(t, "pull_request", "", proj.pullRequestPayload(7, sha, proj.repo))
		require.NotNilf(t, res.JSON200, "the webhook returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Len(t, res.JSON200.RunIds, 2, "the pull request did not queue a plan per stack")
		first := proj.claim(t)
		first.uploadPlan(t)

		// Action
		first.finish(t, 0)
		second := proj.claim(t)
		second.uploadPlan(t)
		second.finish(t, 0)

		// Assert
		status := proj.gh.ExpectEvent[github.CommitStatusSet](t, func(e github.CommitStatusSet) bool {
			return e.State == "success"
		})
		require.Equal(t, "2 stacks: 2 to add, 0 to change, 0 to destroy", status.Description)
		proj.gh.ExpectEvent[github.CommentEdited](t, func(e github.CommentEdited) bool {
			return strings.Count(e.Body, "+ null_resource.example") == 2
		})
		repo := proj.gh.Repository(t, proj.repo)
		require.Len(t, repo.Comments, 1, "the stacks did not share one comment")
		require.Contains(t, repo.Comments[0].Body, "| `default` | Planned |")
		require.Contains(t, repo.Comments[0].Body, "| `second` | Planned |")
		for _, reported := range repo.Statuses {
			require.Equal(t, "infisical/iac/"+proj.project.ID, reported.Context, "a stack reported a status of its own")
			if reported.State == "success" {
				require.Equal(t, status.Description, reported.Description, "the commit passed before every stack had planned")
			}
		}
	})
}
