package service_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
)

// awaitingConfirmation stores a run whose plan waits for a user, holding its stack's lock as a planned run does.
func awaitingConfirmation(t *testing.T, e *env, stack *models.Stack) *models.Run {
	t.Helper()
	ctx := context.Background()
	run := insertRun(t, e, stack)
	now := time.Now()
	if err := run.StartPlanning(now); err != nil {
		t.Fatal(err)
	}
	if _, err := run.FinishPlan(models.PlanChanges{Add: 1}, true, stack.CurrentStateVersionID(), now); err != nil {
		t.Fatal(err)
	}
	if err := e.fake.Stores().Runs.Save(ctx, run); err != nil {
		t.Fatal(err)
	}
	if err := stack.LockForRun(run.ID(), now); err != nil {
		t.Fatal(err)
	}
	if err := e.fake.Stores().Stacks.Save(ctx, stack); err != nil {
		t.Fatal(err)
	}
	return run
}

func TestConfirmRunQueuesApply(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	stack := e.createStack(t, "network")
	ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
	run := awaitingConfirmation(t, e, stack)

	_, err := e.svc(viewer).ConfirmRun(ctx, e.user, ref, run.ID())
	assertStatus(t, err, http.StatusForbidden, "")

	confirmed, err := e.svc(operator).ConfirmRun(ctx, e.user, ref, run.ID())
	if err != nil {
		t.Fatal(err)
	}
	if confirmed.Status() != models.RunStatusApplying {
		t.Fatalf("status = %s", confirmed.Status())
	}
	jobs, _ := e.fake.Stores().RunJobs.ListByRunID(ctx, run.ID())
	if len(jobs) != 1 || jobs[0].Type() != models.RunJobTypeApply {
		t.Fatalf("jobs = %d, want one apply", len(jobs))
	}
}

func TestDiscardRunReleasesTheStack(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	stack := e.createStack(t, "network")
	ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
	run := awaitingConfirmation(t, e, stack)

	discarded, err := e.svc(operator).DiscardRun(ctx, e.user, ref, run.ID())
	if err != nil {
		t.Fatal(err)
	}
	if discarded.Status() != models.RunStatusDiscarded {
		t.Fatalf("status = %s", discarded.Status())
	}
	after, _ := e.fake.Stores().Stacks.FindByID(ctx, ref)
	if after.Lock() != nil {
		t.Fatal("stack is still locked")
	}
}

func TestCancelRunRefusesEndedRunAndMissingRun(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	stack := e.createStack(t, "network")
	ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
	run := awaitingConfirmation(t, e, stack)

	if _, err := e.svc(operator).CancelRun(ctx, e.user, ref, run.ID()); err != nil {
		t.Fatal(err)
	}
	_, err := e.svc(operator).CancelRun(ctx, e.user, ref, run.ID())
	assertStatus(t, err, http.StatusConflict, "The run has already ended (canceled)")

	missing := "00000000-0000-0000-0000-000000000000"
	_, err = e.svc(operator).CancelRun(ctx, e.user, ref, missing)
	assertStatus(t, err, http.StatusNotFound, "Run '"+missing+"' not found")
}

func TestRunReadsAndMissingRun(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	stack := e.createStack(t, "network")
	ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
	run := insertRun(t, e, stack)

	runs, total, err := e.svc(viewer).ListRuns(ctx, e.user, store.RunListInput{StackRef: ref, Limit: 25})
	if err != nil || total != 1 || runs[0].ID() != run.ID() {
		t.Fatalf("runs = %d/%d, err = %v", len(runs), total, err)
	}
	logs, err := e.svc(viewer).RunLogs(ctx, e.user, ref, run.ID(), nil)
	if err != nil || logs.Text != "" || logs.IsComplete {
		t.Fatalf("logs = %+v, err = %v", logs, err)
	}
	review, err := e.svc(viewer).RunPlanReview(ctx, e.user, ref, run.ID())
	if err != nil || review != nil {
		t.Fatalf("review = %v, err = %v", review, err)
	}
	missing := "00000000-0000-0000-0000-000000000000"
	_, _, err = e.svc(viewer).GetRun(ctx, e.user, ref, missing)
	assertStatus(t, err, http.StatusNotFound, "Run '"+missing+"' not found")
}
