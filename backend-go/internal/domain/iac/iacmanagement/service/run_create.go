package service

import (
	"slices"
	"time"

	"context"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	maxActiveRunsPerStack            = 50
	maxActivePullRequestRunsPerStack = 25
)

// NewRunRequest is a run to queue on a stack.
type NewRunRequest struct {
	ProjectID         string
	StackID           string
	Kind              models.RunKind
	Trigger           models.RunTrigger
	Message           string
	Branch            string
	CommitSha         string
	PullRequestNumber *int
	CreatedByUserID   *string
}

// runSource is the repository a retried commit exists in; a retry is refused once the project tracks another.
type runSource struct {
	repository  *string
	vcsProvider *models.VcsProvider
}

// QueuedRuns is what one queued webhook run started and the older plans of its pull request it replaced.
type QueuedRuns struct {
	Run        *models.Run
	Superseded []*models.Run
}

func userIDPointer(actor *auth.Identity) *string {
	if id := userIDOf(actor); id != "" {
		return &id
	}
	return nil
}

// startRun queues a manual run of a commit the caller resolved.
func (s *Service) startRun(ctx context.Context, actor *auth.Identity, in NewRunRequest) (*models.Run, error) {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(ActionPlan, SubjectRuns); err != nil {
		return nil, err
	}
	in.Trigger = models.RunTriggerManual
	in.CreatedByUserID = userIDPointer(actor)
	return s.createRunOrFail(ctx, in, assertMayAutoApply(permission, in.Kind), nil)
}

// RetryRun queues a new run of a failed, discarded or canceled run's commit.
func (s *Service) RetryRun(ctx context.Context, actor *auth.Identity, ref store.StackRef, runID string) (*models.Run, error) {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, ref.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(ActionPlan, SubjectRuns); err != nil {
		return nil, err
	}
	original, err := s.deps.Stores.Runs.FindByID(ctx, ref, runID)
	if err != nil {
		return nil, err
	}
	if original == nil {
		return nil, errutil.NotFound("Run '%s' not found", runID)
	}
	if !original.IsTerminal() {
		return nil, errutil.Conflict("The run has not ended yet. Cancel it before retrying.")
	}
	if !original.IsRetryable() {
		return nil, errutil.Conflict("The run finished successfully, so there is nothing to retry. Start a new run instead.")
	}
	rec := original.Record()
	in := NewRunRequest{
		ProjectID: ref.ProjectID, StackID: ref.StackID, Kind: rec.Kind, Trigger: rec.Trigger, Message: rec.Message,
		Branch: rec.Branch, CommitSha: rec.CommitSha, PullRequestNumber: rec.PullRequestNumber,
		CreatedByUserID: userIDPointer(actor),
	}
	run, err := s.createRunOrFail(ctx, in, assertMayAutoApply(permission, rec.Kind), &runSource{repository: rec.Repository, vcsProvider: rec.VcsProvider})
	if err != nil {
		return nil, err
	}
	s.ReportRun(ctx, run)
	return run, nil
}

// QueueRun queues a run a repository event started. Two deliveries of one event queue one run: the second finds the
// first unfinished and queues nothing.
func (s *Service) QueueRun(ctx context.Context, in NewRunRequest) (*QueuedRuns, error) {
	return s.createRun(ctx, in, nil, nil, true)
}

// assertMayAutoApply refuses a run that applies by itself to someone who could never confirm it. It is checked on
// the settings the run is created with.
func assertMayAutoApply(permission ProjectPermission, kind models.RunKind) func(models.ExecutionSettings) error {
	return func(settings models.ExecutionSettings) error {
		if settings.AutoApply && kind == models.RunKindPlanAndApply {
			return permission.Assert(ActionApply, SubjectRuns)
		}
		return nil
	}
}

func (s *Service) createRunOrFail(ctx context.Context, in NewRunRequest, assertAllowed func(models.ExecutionSettings) error, source *runSource) (*models.Run, error) {
	queued, err := s.createRun(ctx, in, assertAllowed, source, false)
	if err != nil {
		return nil, err
	}
	if queued.Run == nil {
		return nil, errutil.Conflict("The stack already has an unfinished run for this commit")
	}
	return queued.Run, nil
}

func (s *Service) createRun(ctx context.Context, in NewRunRequest, assertAllowed func(models.ExecutionSettings) error, source *runSource, fromWebhook bool) (*QueuedRuns, error) {
	queued := &QueuedRuns{}
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		ref := store.StackRef{ProjectID: in.ProjectID, StackID: in.StackID}
		// The stack's lock makes the count and the insert one step, and reads the settings the run is created with.
		stack, err := lockStack(ctx, &st, ref)
		if err != nil {
			return err
		}
		settings, err := st.ProjectSettings.FindByProjectID(ctx, in.ProjectID)
		if err != nil {
			return err
		}
		if fromWebhook {
			active, err := st.Runs.FindActiveForCommit(ctx, in.StackID, in.Trigger, in.CommitSha)
			if err != nil || active != nil {
				return err
			}
		}
		if settings == nil || !settings.HasExecutor() {
			return errutil.BadRequest("Choose a gateway or gateway pool in the project's execution settings before starting a run")
		}
		if assertAllowed != nil {
			if err := assertAllowed(stack.ExecutionSettings()); err != nil {
				return err
			}
		}
		now := s.deps.Now()
		isPullRequest := in.Trigger == models.RunTriggerPullRequest
		if fromWebhook && isPullRequest && in.PullRequestNumber != nil {
			if queued.Superseded, err = supersedePullRequestRuns(ctx, &st, stack, *in.PullRequestNumber, now); err != nil {
				return err
			}
		}
		active, err := st.Runs.CountActive(ctx, in.StackID, &isPullRequest)
		if err != nil {
			return err
		}
		if isPullRequest && active >= maxActivePullRequestRunsPerStack {
			return errutil.DailyQuotaExceeded("The stack already has %d unfinished pull request plans. Cancel some or wait for them to finish.", maxActivePullRequestRunsPerStack)
		}
		if !isPullRequest && active >= maxActiveRunsPerStack {
			return errutil.DailyQuotaExceeded("The stack already has %d unfinished runs. Cancel or finish some before starting another.", maxActiveRunsPerStack)
		}
		connection, err := st.VcsConnections.FindByProjectID(ctx, in.ProjectID)
		if err != nil {
			return err
		}
		if source != nil && (source.repository == nil || connection == nil || !connection.Tracks(*source.repository) ||
			source.vcsProvider == nil || connection.Provider() != *source.vcsProvider) {
			return errutil.BadRequest("The project's repository changed after this run was queued. Start a new run instead.")
		}
		var repository *string
		var provider *models.VcsProvider
		if connection != nil {
			repo, p := connection.Repository(), connection.Provider()
			repository, provider = &repo, &p
		}
		run, err := models.NewRun(models.NewRunInput{
			ProjectID: in.ProjectID, StackID: in.StackID, Kind: in.Kind, Trigger: in.Trigger, Message: in.Message,
			Branch: in.Branch, CommitSha: in.CommitSha, Repository: repository, VcsProvider: provider,
			PullRequestNumber: in.PullRequestNumber, CreatedByUserID: in.CreatedByUserID,
			Settings: stack.ExecutionSettings(), Now: now,
		})
		if err != nil {
			return err
		}
		if err := st.Runs.Insert(ctx, run); err != nil {
			return err
		}
		queued.Run = run
		return st.RunJobs.Insert(ctx, models.NewRunJob(run.ID(), run.ProjectID(), run.StackID(), models.RunJobTypePlan, run.IsSpeculative(), now))
	})
	if err != nil {
		return nil, err
	}
	return queued, nil
}

// supersedePullRequestRuns ends the older plans of a pull request a newer commit replaces. A running plan is asked
// to stop and ends when its executor answers.
func supersedePullRequestRuns(ctx context.Context, st *store.Stores, stack *models.Stack, number int, now time.Time) ([]*models.Run, error) {
	older, err := st.Runs.ListActiveForPullRequest(ctx, stack.ID(), number)
	if err != nil {
		return nil, err
	}
	var canceled []*models.Run
	for _, run := range older {
		jobs, err := st.RunJobs.ListByRunID(ctx, run.ID())
		if err != nil {
			return nil, err
		}
		i := slices.IndexFunc(jobs, func(job *models.RunJob) bool { return job.IsRunning() })
		if i >= 0 {
			jobs[i].RequestCancel(now)
			if err := st.RunJobs.Save(ctx, jobs[i]); err != nil {
				return nil, err
			}
			continue
		}
		if err := run.Cancel(now, "Replaced by a plan of a newer commit to the pull request."); err != nil {
			return nil, err
		}
		if err := endRun(ctx, st, stack, run, now, true); err != nil {
			return nil, err
		}
		canceled = append(canceled, run)
	}
	return canceled, nil
}
