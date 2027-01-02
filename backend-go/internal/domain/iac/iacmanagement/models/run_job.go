package models

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// RunJobType is the half of a run a job executes.
type RunJobType string

const (
	RunJobTypePlan  RunJobType = "plan"
	RunJobTypeApply RunJobType = "apply"
)

// RunJobStatus is where a job is in its lifecycle.
type RunJobStatus string

const (
	RunJobStatusQueued   RunJobStatus = "queued"
	RunJobStatusRunning  RunJobStatus = "running"
	RunJobStatusFinished RunJobStatus = "finished"
	RunJobStatusFailed   RunJobStatus = "failed"
	RunJobStatusCanceled RunJobStatus = "canceled"
)

// JobLease is how long a claim lasts without a renewal. An executor renews every few seconds while it reports;
// three missed renewals in a row is unusual on a healthy network, and a shorter lease would end long applies during
// a brief outage.
const JobLease = 120 * time.Second

// JobStopGrace is how long a job past its deadline is given to let the engine save state and report back. Past that
// its lease expires whatever the executor says.
const JobStopGrace = 5 * time.Minute

// How long a job may run from its claim. A run executes repository code, so without a limit a pull request could
// hold a gateway's only slot, and a hung apply the stack's lock, until someone noticed and canceled it.
const (
	maxSpeculativePlanDuration = time.Hour
	maxPlanDuration            = 2 * time.Hour
	maxApplyDuration           = 6 * time.Hour
)

const jobTokenPrefix = "iacjob"

var uuidPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// RunJobRecord is a job as stored.
type RunJobRecord struct {
	ID                string
	RunID             string
	ProjectID         string
	StackID           string
	Type              RunJobType
	Status            RunJobStatus
	IsSpeculative     bool
	GatewayID         *string
	TokenHash         *string
	ClaimedAt         *time.Time
	LeaseExpiresAt    *time.Time
	CancelRequestedAt *time.Time
	FinishedAt        *time.Time
	ExitCode          *int
	ErrorMessage      *string
	CreatedAt         time.Time
}

// RunJob is one plan or one apply of a run: the unit an executor claims. The job token is the only credential a run
// has, and it stops working the moment the job leaves running, which is what fences a lost executor out of the
// stack's state.
type RunJob struct {
	rec RunJobRecord
}

// NewRunJob returns a queued job that has not been stored yet.
func NewRunJob(runID, projectID, stackID string, jobType RunJobType, isSpeculative bool, now time.Time) *RunJob {
	return &RunJob{rec: RunJobRecord{
		ID: uuid.NewString(), RunID: runID, ProjectID: projectID, StackID: stackID, Type: jobType,
		Status: RunJobStatusQueued, IsSpeculative: isSpeculative, CreatedAt: now,
	}}
}

// RestoreRunJob rebuilds a job from stored data. Only stores call it.
func RestoreRunJob(rec RunJobRecord) *RunJob { return &RunJob{rec: rec} }

// ParseJobToken splits `<prefix>.<jobId>.<secret>`. The job id is in the token so the lookup is by primary key,
// never by the secret. ok is false for anything else.
func ParseJobToken(token string) (jobID, secret string, ok bool) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 || parts[0] != jobTokenPrefix || parts[2] == "" || !uuidPattern.MatchString(parts[1]) {
		return "", "", false
	}
	return parts[1], parts[2], true
}

// Record returns the job as stores and handlers read it.
func (j *RunJob) Record() RunJobRecord { return j.rec }

func (j *RunJob) ID() string           { return j.rec.ID }
func (j *RunJob) RunID() string        { return j.rec.RunID }
func (j *RunJob) ProjectID() string    { return j.rec.ProjectID }
func (j *RunJob) StackID() string      { return j.rec.StackID }
func (j *RunJob) Type() RunJobType     { return j.rec.Type }
func (j *RunJob) Status() RunJobStatus { return j.rec.Status }
func (j *RunJob) IsSpeculative() bool  { return j.rec.IsSpeculative }
func (j *RunJob) IsQueued() bool       { return j.rec.Status == RunJobStatusQueued }
func (j *RunJob) IsRunning() bool      { return j.rec.Status == RunJobStatusRunning }

// IsCancelRequested reports whether the executor was asked to stop.
func (j *RunJob) IsCancelRequested() bool { return j.rec.CancelRequestedAt != nil }

// MaxDuration is how long the job may run from its claim.
func (j *RunJob) MaxDuration() time.Duration {
	if j.rec.Type == RunJobTypeApply {
		return maxApplyDuration
	}
	if j.rec.IsSpeculative {
		return maxSpeculativePlanDuration
	}
	return maxPlanDuration
}

// Deadline is when the job must stop, nil before it is claimed.
func (j *RunJob) Deadline() *time.Time {
	if j.rec.ClaimedAt == nil {
		return nil
	}
	d := j.rec.ClaimedAt.Add(j.MaxDuration())
	return &d
}

// IsPastDeadline reports whether now is at or after the deadline.
func (j *RunJob) IsPastDeadline(now time.Time) bool {
	d := j.Deadline()
	return d != nil && !d.After(now)
}

// WasStoppedAtDeadline reports whether the job ran out of time rather than being stopped by someone.
func (j *RunJob) WasStoppedAtDeadline() bool {
	d := j.Deadline()
	return d != nil && j.rec.CancelRequestedAt != nil && !j.rec.CancelRequestedAt.Before(*d)
}

// TimeoutMessage is the run's error when the job ran out of time.
func (j *RunJob) TimeoutMessage() string {
	advice := ""
	if j.rec.Type == RunJobTypeApply {
		advice = " Some resources may have been changed: review the state before starting another run."
	}
	what := string(j.rec.Type)
	if j.rec.IsSpeculative {
		what = "speculative plan"
	}
	return fmt.Sprintf("The %s ran longer than %s and was stopped.%s", what, describeDuration(j.MaxDuration()), advice)
}

// Claim gives the job to gatewayID and returns the token, which is never stored: only its hash is.
func (j *RunJob) Claim(gatewayID string, now time.Time) (string, error) {
	if !j.IsQueued() {
		return "", stateConflict("The job was already %s", j.rec.Status)
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", errutil.InternalServer("Failed to generate job token").WithErrf("RunJob.Claim: %w", err)
	}
	secret := hex.EncodeToString(buf)
	hash := hashJobSecret(secret)
	j.rec.Status, j.rec.GatewayID, j.rec.TokenHash, j.rec.ClaimedAt = RunJobStatusRunning, &gatewayID, &hash, &now
	expiry := j.nextLeaseExpiry(now)
	j.rec.LeaseExpiresAt = &expiry
	return fmt.Sprintf("%s.%s.%s", jobTokenPrefix, j.rec.ID, secret), nil
}

// MatchesSecret compares secret against the stored hash in constant time.
func (j *RunJob) MatchesSecret(secret string) bool {
	if j.rec.TokenHash == nil {
		return false
	}
	expected, err := hex.DecodeString(*j.rec.TokenHash)
	if err != nil {
		return false
	}
	actual := sha256.Sum256([]byte(secret))
	return subtle.ConstantTimeCompare(expected, actual[:]) == 1
}

// IsLeaseExpired reports whether a running job's lease ran out.
func (j *RunJob) IsLeaseExpired(now time.Time) bool {
	return j.IsRunning() && j.rec.LeaseExpiresAt != nil && !j.rec.LeaseExpiresAt.After(now)
}

// AssertActive is the fence. Every call a run makes passes through here, so a job that was expired, canceled or
// finished can no longer read variables or write state, even though its container may still be running somewhere.
func (j *RunJob) AssertActive(now time.Time) error {
	if !j.IsRunning() {
		return errutil.Unauthorized("This job is no longer running (%s)", j.rec.Status)
	}
	if j.IsLeaseExpired(now) {
		return errutil.Unauthorized("This job's lease has expired")
	}
	return nil
}

// RenewLease extends the lease. Past the deadline a renewal asks the executor to stop, and never extends the lease
// beyond the grace period.
func (j *RunJob) RenewLease(now time.Time) error {
	if err := j.AssertActive(now); err != nil {
		return err
	}
	if j.IsPastDeadline(now) {
		j.RequestCancel(now)
	}
	expiry := j.nextLeaseExpiry(now)
	j.rec.LeaseExpiresAt = &expiry
	return nil
}

// RequestCancel asks a running job to stop. It stays running until its executor reports back, so the engine can
// finish writing state; the lease still bounds how long that can take.
func (j *RunJob) RequestCancel(now time.Time) {
	if j.IsRunning() && j.rec.CancelRequestedAt == nil {
		j.rec.CancelRequestedAt = &now
	}
}

// Finish records the executor's exit code.
func (j *RunJob) Finish(exitCode int, now time.Time) error {
	if err := j.AssertActive(now); err != nil {
		return err
	}
	j.rec.Status = RunJobStatusFailed
	if exitCode == 0 {
		j.rec.Status = RunJobStatusFinished
	}
	j.rec.ExitCode = &exitCode
	j.end(now)
	return nil
}

// Fail ends a queued or running job with message; an ended job is left as it is.
func (j *RunJob) Fail(message string, now time.Time) {
	if !j.IsQueued() && !j.IsRunning() {
		return
	}
	j.rec.Status, j.rec.ErrorMessage = RunJobStatusFailed, &message
	j.end(now)
}

// Cancel ends a queued or running job; an ended job is left as it is.
func (j *RunJob) Cancel(now time.Time) {
	if !j.IsQueued() && !j.IsRunning() {
		return
	}
	j.rec.Status = RunJobStatusCanceled
	j.end(now)
}

func (j *RunJob) nextLeaseExpiry(now time.Time) time.Time {
	renewed := now.Add(JobLease)
	d := j.Deadline()
	if d == nil {
		return renewed
	}
	if limit := d.Add(JobStopGrace); limit.Before(renewed) {
		return limit
	}
	return renewed
}

func (j *RunJob) end(now time.Time) {
	j.rec.FinishedAt, j.rec.LeaseExpiresAt, j.rec.TokenHash = &now, nil, nil
}

func hashJobSecret(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(sum[:])
}

func describeDuration(d time.Duration) string {
	hours := d.Hours()
	if hours == 1 {
		return "1 hour"
	}
	return fmt.Sprintf("%g hours", hours)
}
