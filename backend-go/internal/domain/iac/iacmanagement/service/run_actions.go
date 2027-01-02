package service

import (
	"context"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ConfirmRun approves a plan and queues its apply. Only a user confirms: an apply must be traceable to a person.
func (s *Service) ConfirmRun(ctx context.Context, actor *auth.Identity, ref store.StackRef, runID string) (*models.Run, error) {
	if err := s.assertCanRun(ctx, actor, ref.ProjectID, ActionApply); err != nil {
		return nil, err
	}
	userID := userIDOf(actor)
	if userID == "" {
		return nil, errutil.BadRequest("Only a user can confirm a run")
	}
	return s.changeRun(ctx, ref, runID, func(st *store.Stores, stack *models.Stack, run *models.Run) error {
		if err := run.Confirm(userID); err != nil {
			return err
		}
		if err := stack.AssertHeldByRun(run.ID()); err != nil {
			return err
		}
		// The run has held the lock since its plan, so this differs only after a force-unlock; applying a plan over
		// state it never saw is the failure the lock exists to prevent.
		if run.IsStale(stack.CurrentStateVersionID()) {
			return errutil.Conflict("The stack's state changed after this plan was made. Discard the run and start a new one.")
		}
		if err := st.Runs.Save(ctx, run); err != nil {
			return err
		}
		return st.RunJobs.Insert(ctx, models.NewRunJob(run.ID(), ref.ProjectID, ref.StackID, models.RunJobTypeApply, false, s.deps.Now()))
	})
}

func (s *Service) DiscardRun(ctx context.Context, actor *auth.Identity, ref store.StackRef, runID string) (*models.Run, error) {
	if err := s.assertCanRun(ctx, actor, ref.ProjectID, ActionApply); err != nil {
		return nil, err
	}
	return s.changeRun(ctx, ref, runID, func(st *store.Stores, stack *models.Stack, run *models.Run) error {
		now := s.deps.Now()
		if err := run.Discard(now); err != nil {
			return err
		}
		return endRun(ctx, st, stack, run, now, true)
	})
}

// CancelRun asks a running job to stop instead of ending its run: the engine may be writing state, and it keeps the
// stack's lock until its executor answers or its lease runs out.
func (s *Service) CancelRun(ctx context.Context, actor *auth.Identity, ref store.StackRef, runID string) (*models.Run, error) {
	if err := s.assertCanRun(ctx, actor, ref.ProjectID, ActionCancel); err != nil {
		return nil, err
	}
	return s.changeRun(ctx, ref, runID, func(st *store.Stores, stack *models.Stack, run *models.Run) error {
		if run.IsTerminal() {
			return errutil.Conflict("The run has already ended (%s)", run.Status())
		}
		now := s.deps.Now()
		jobs, err := st.RunJobs.ListByRunID(ctx, run.ID())
		if err != nil {
			return err
		}
		for _, job := range jobs {
			if job.IsRunning() {
				job.RequestCancel(now)
				return st.RunJobs.Save(ctx, job)
			}
		}
		if err := run.Cancel(now, ""); err != nil {
			return err
		}
		return endRun(ctx, st, stack, run, now, true)
	})
}

// changeRun applies change to a run under its stack's lock, then tells the repository the run's new status.
func (s *Service) changeRun(ctx context.Context, ref store.StackRef, runID string, change func(*store.Stores, *models.Stack, *models.Run) error) (*models.Run, error) {
	var run *models.Run
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		stack, err := lockStack(ctx, &st, ref)
		if err != nil {
			return err
		}
		found, err := st.Runs.FindByID(ctx, ref, runID)
		if err != nil {
			return err
		}
		if found == nil {
			return errutil.NotFound("Run '%s' not found", runID)
		}
		run = found
		return change(&st, stack, found)
	})
	if err != nil {
		return nil, err
	}
	s.deps.Reporter.ReportRun(ctx, run)
	return run, nil
}

func (s *Service) assertCanRun(ctx context.Context, actor *auth.Identity, projectID, action string) error {
	permission, err := s.deps.Permission.IacPermission(ctx, actor, projectID)
	if err != nil {
		return err
	}
	return permission.Assert(action, SubjectRuns)
}
