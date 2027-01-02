package models

import (
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
)

// RunStatus is where a run is in its lifecycle.
type RunStatus string

const (
	RunStatusPending            RunStatus = "pending"
	RunStatusPlanning           RunStatus = "planning"
	RunStatusNeedsConfirmation  RunStatus = "needs-confirmation"
	RunStatusApplying           RunStatus = "applying"
	RunStatusApplied            RunStatus = "applied"
	RunStatusPlannedAndFinished RunStatus = "planned-and-finished"
	RunStatusErrored            RunStatus = "errored"
	RunStatusDiscarded          RunStatus = "discarded"
	RunStatusCanceled           RunStatus = "canceled"
)

// RunKind says what a run does after its plan.
type RunKind string

const (
	RunKindPlanAndApply RunKind = "plan-and-apply"
	RunKindSpeculative  RunKind = "speculative"
	RunKindDestroy      RunKind = "destroy"
)

// RunTrigger is what queued a run.
type RunTrigger string

const (
	RunTriggerManual      RunTrigger = "manual"
	RunTriggerVcsPush     RunTrigger = "vcs-push"
	RunTriggerPullRequest RunTrigger = "pull-request"
)

// PlanOutcome is what happens to a run once its plan finishes.
type PlanOutcome string

const (
	// PlanOutcomeFinished means nothing to apply, or the run may never apply. The run is over and gives the lock back.
	PlanOutcomeFinished             PlanOutcome = "finished"
	PlanOutcomeAwaitingConfirmation PlanOutcome = "awaiting-confirmation"
	PlanOutcomeApply                PlanOutcome = "apply"
)

// RunActiveStatuses are the statuses of a run that has not ended.
var RunActiveStatuses = []RunStatus{RunStatusPending, RunStatusPlanning, RunStatusNeedsConfirmation, RunStatusApplying}

var (
	terminalRunStatuses  = []RunStatus{RunStatusApplied, RunStatusPlannedAndFinished, RunStatusErrored, RunStatusDiscarded, RunStatusCanceled}
	retryableRunStatuses = []RunStatus{RunStatusErrored, RunStatusDiscarded, RunStatusCanceled}
)

const maxRunMessageLength = 512

// PlanChanges counts what a plan adds, changes and destroys.
type PlanChanges struct {
	Add     int
	Change  int
	Destroy int
}

// RunRecord is a run as stored.
type RunRecord struct {
	ID        string
	ProjectID string
	StackID   string
	Status    RunStatus
	Kind      RunKind
	Trigger   RunTrigger
	Message   string
	Branch    string
	CommitSha string
	// The repository connected when the run was queued, which is where its commit is.
	Repository         *string
	VcsProvider        *VcsProvider
	PullRequestNumber  *int
	CreatedByUserID    *string
	ConfirmedByUserID  *string
	AutoApply          bool
	Engine             Engine
	EngineVersion      string
	CustomImage        *string
	CustomCommand      *string
	WorkingDir         string
	BaseStateVersionID *string
	ResourcesToAdd     *int
	ResourcesToChange  *int
	ResourcesToDestroy *int
	ErrorMessage       *string
	StartedAt          *time.Time
	FinishedAt         *time.Time
	CreatedAt          time.Time
}

// Run is one plan of a stack, and the apply that may follow it.
type Run struct {
	rec RunRecord
}

// NewRunInput is what queuing a run needs.
type NewRunInput struct {
	ProjectID         string
	StackID           string
	Kind              RunKind
	Trigger           RunTrigger
	Message           string
	Branch            string
	CommitSha         string
	Repository        *string
	VcsProvider       *VcsProvider
	PullRequestNumber *int
	CreatedByUserID   *string
	Settings          ExecutionSettings
	Now               time.Time
}

// NewRun validates in and returns a pending run that has not been stored yet.
func NewRun(in NewRunInput) (*Run, error) {
	message := strings.TrimSpace(in.Message)
	if jsLength(message) > maxRunMessageLength {
		return nil, ruleViolation("Run message cannot be longer than %d characters", maxRunMessageLength)
	}
	if in.Kind == RunKindSpeculative && in.Trigger == RunTriggerVcsPush {
		return nil, ruleViolation("A push to the tracked branch cannot start a speculative plan")
	}
	if in.Trigger == RunTriggerPullRequest && in.Kind != RunKindSpeculative {
		return nil, ruleViolation("A pull request can only start a speculative plan")
	}
	return &Run{rec: RunRecord{
		ID: uuid.NewString(), ProjectID: in.ProjectID, StackID: in.StackID, Status: RunStatusPending,
		Kind: in.Kind, Trigger: in.Trigger, Message: message, Branch: in.Branch, CommitSha: in.CommitSha,
		Repository: in.Repository, VcsProvider: in.VcsProvider, PullRequestNumber: in.PullRequestNumber,
		CreatedByUserID: in.CreatedByUserID,
		// A destroy is always confirmed by a person, whatever the stack's auto-apply setting.
		AutoApply: in.Settings.AutoApply && in.Kind == RunKindPlanAndApply,
		Engine:    in.Settings.Engine, EngineVersion: in.Settings.EngineVersion,
		CustomImage: in.Settings.CustomImage, CustomCommand: in.Settings.CustomCommand,
		WorkingDir: in.Settings.WorkingDir, CreatedAt: in.Now,
	}}, nil
}

// RestoreRun rebuilds a run from stored data. Only stores call it.
func RestoreRun(rec RunRecord) *Run { return &Run{rec: rec} }

// Record returns the run as stores and handlers read it.
func (r *Run) Record() RunRecord { return r.rec }

func (r *Run) ID() string                  { return r.rec.ID }
func (r *Run) ProjectID() string           { return r.rec.ProjectID }
func (r *Run) StackID() string             { return r.rec.StackID }
func (r *Run) Status() RunStatus           { return r.rec.Status }
func (r *Run) Kind() RunKind               { return r.rec.Kind }
func (r *Run) CreatedAt() time.Time        { return r.rec.CreatedAt }
func (r *Run) BaseStateVersionID() *string { return r.rec.BaseStateVersionID }

// IsSpeculative reports whether the run only reads state, so it never takes the stack's lock and never applies.
func (r *Run) IsSpeculative() bool { return r.rec.Kind == RunKindSpeculative }

func (r *Run) IsTerminal() bool  { return slices.Contains(terminalRunStatuses, r.rec.Status) }
func (r *Run) IsRetryable() bool { return slices.Contains(retryableRunStatuses, r.rec.Status) }

// StartPlanning moves a pending run to planning.
func (r *Run) StartPlanning(now time.Time) error {
	if err := r.assertStatus("start planning", RunStatusPending); err != nil {
		return err
	}
	r.rec.Status, r.rec.StartedAt = RunStatusPlanning, &now
	return nil
}

// FinishPlan records the plan and decides what comes next.
func (r *Run) FinishPlan(changes PlanChanges, needsApply bool, baseStateVersionID *string, now time.Time) (PlanOutcome, error) {
	if err := r.assertStatus("finish its plan", RunStatusPlanning); err != nil {
		return "", err
	}
	r.rec.ResourcesToAdd, r.rec.ResourcesToChange, r.rec.ResourcesToDestroy = &changes.Add, &changes.Change, &changes.Destroy
	r.rec.BaseStateVersionID = baseStateVersionID
	if r.IsSpeculative() || !needsApply {
		r.rec.Status, r.rec.FinishedAt = RunStatusPlannedAndFinished, &now
		return PlanOutcomeFinished, nil
	}
	if r.rec.AutoApply {
		r.rec.Status = RunStatusApplying
		return PlanOutcomeApply, nil
	}
	r.rec.Status = RunStatusNeedsConfirmation
	return PlanOutcomeAwaitingConfirmation, nil
}

// Confirm approves the plan for applying.
func (r *Run) Confirm(userID string) error {
	if err := r.assertStatus("be confirmed", RunStatusNeedsConfirmation); err != nil {
		return err
	}
	r.rec.Status, r.rec.ConfirmedByUserID = RunStatusApplying, &userID
	return nil
}

// IsStale reports whether the state moved since the plan was computed. Applying it on top of anything else would
// overwrite changes the plan never saw.
func (r *Run) IsStale(currentStateVersionID *string) bool {
	return deref(r.rec.BaseStateVersionID) != deref(currentStateVersionID)
}

// FinishApply ends an applying run.
func (r *Run) FinishApply(now time.Time) error {
	if err := r.assertStatus("finish applying", RunStatusApplying); err != nil {
		return err
	}
	r.rec.Status, r.rec.FinishedAt = RunStatusApplied, &now
	return nil
}

// Discard drops a plan waiting for confirmation.
func (r *Run) Discard(now time.Time) error {
	if err := r.assertStatus("be discarded", RunStatusNeedsConfirmation); err != nil {
		return err
	}
	r.rec.Status, r.rec.FinishedAt = RunStatusDiscarded, &now
	return nil
}

// Cancel ends a run that has not ended yet. reason is kept as the error message when not empty.
func (r *Run) Cancel(now time.Time, reason string) error {
	if r.IsTerminal() {
		return stateConflict("The run has already ended (%s)", r.rec.Status)
	}
	r.rec.Status = RunStatusCanceled
	if reason != "" {
		r.rec.ErrorMessage = &reason
	}
	r.rec.FinishedAt = &now
	return nil
}

// Fail ends the run as errored. A run that already ended keeps its outcome.
func (r *Run) Fail(message string, now time.Time) {
	if r.IsTerminal() {
		return
	}
	r.rec.Status, r.rec.ErrorMessage, r.rec.FinishedAt = RunStatusErrored, &message, &now
}

func (r *Run) assertStatus(action string, allowed ...RunStatus) error {
	if !slices.Contains(allowed, r.rec.Status) {
		return stateConflict("The run cannot %s while it is %s", action, r.rec.Status)
	}
	return nil
}
