package models

import (
	"errors"
	"testing"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

var jobClaimedAt = time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC)

func jobAt(d time.Duration) time.Time { return jobClaimedAt.Add(d) }

func claimedJob(t *testing.T, jobType RunJobType, speculative bool) *RunJob {
	t.Helper()
	j := NewRunJob("run", "project", "stack", jobType, speculative, jobClaimedAt)
	if _, err := j.Claim("gateway", jobClaimedAt); err != nil {
		t.Fatal(err)
	}
	return j
}

// renewedUntil is the job as it would be at now after an executor kept renewing it.
func renewedUntil(j *RunJob, now time.Time) *RunJob {
	rec := j.Record()
	lease := now.Add(time.Second)
	rec.LeaseExpiresAt = &lease
	return RestoreRunJob(rec)
}

func TestRunJobDeadline(t *testing.T) {
	for _, tc := range []struct {
		jobType     RunJobType
		speculative bool
		hours       int
	}{{RunJobTypePlan, true, 1}, {RunJobTypePlan, false, 2}, {RunJobTypeApply, false, 6}} {
		j := claimedJob(t, tc.jobType, tc.speculative)
		if d := j.Deadline(); d == nil || !d.Equal(jobAt(time.Duration(tc.hours)*time.Hour)) {
			t.Fatalf("%s speculative=%v deadline = %v", tc.jobType, tc.speculative, d)
		}
	}
}

func TestRunJobRenewsBeforeDeadlineWithoutStopping(t *testing.T) {
	j := renewedUntil(claimedJob(t, RunJobTypePlan, false), jobAt(time.Hour))
	if err := j.RenewLease(jobAt(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if j.IsCancelRequested() || !j.Record().LeaseExpiresAt.Equal(jobAt(time.Hour+JobLease)) {
		t.Fatalf("renewal = %+v", j.Record())
	}
}

func TestRunJobAsksToStopPastDeadlineAndCallsItATimeout(t *testing.T) {
	now := jobAt(6*time.Hour + 10*time.Second)
	j := renewedUntil(claimedJob(t, RunJobTypeApply, false), now)
	if err := j.RenewLease(now); err != nil {
		t.Fatal(err)
	}
	if !j.IsCancelRequested() || !j.WasStoppedAtDeadline() {
		t.Fatal("not stopped at the deadline")
	}
	const want = "The apply ran longer than 6 hours and was stopped. Some resources may have been changed: review the state before starting another run."
	if got := j.TimeoutMessage(); got != want {
		t.Fatalf("message = %q", got)
	}
}

func TestRunJobCancelBeforeDeadlineIsNotATimeout(t *testing.T) {
	now := jobAt(time.Hour + 10*time.Second)
	j := renewedUntil(claimedJob(t, RunJobTypePlan, true), now)
	j.RequestCancel(jobAt(30 * time.Minute))
	if err := j.RenewLease(now); err != nil {
		t.Fatal(err)
	}
	if j.WasStoppedAtDeadline() {
		t.Fatal("a requested cancel counted as a timeout")
	}
}

func TestRunJobNeverRenewsPastGrace(t *testing.T) {
	graceEnds := jobAt(time.Hour + JobStopGrace)
	now := graceEnds.Add(-10 * time.Second)
	j := renewedUntil(claimedJob(t, RunJobTypePlan, true), now)
	if err := j.RenewLease(now); err != nil {
		t.Fatal(err)
	}
	if !j.Record().LeaseExpiresAt.Equal(graceEnds) {
		t.Fatalf("lease = %v", j.Record().LeaseExpiresAt)
	}
	before := j.Record()
	err := j.RenewLease(graceEnds)
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != 401 {
		t.Fatalf("renewal at grace end: err = %v", err)
	}
	if !j.Record().LeaseExpiresAt.Equal(*before.LeaseExpiresAt) {
		t.Fatal("a refused renewal moved the lease")
	}
}

func TestRunJobSpeculativeTimeoutMessage(t *testing.T) {
	const want = "The speculative plan ran longer than 1 hour and was stopped."
	if got := claimedJob(t, RunJobTypePlan, true).TimeoutMessage(); got != want {
		t.Fatalf("message = %q", got)
	}
}

func TestRunJobToken(t *testing.T) {
	j := NewRunJob("run", "project", "stack", RunJobTypePlan, false, jobClaimedAt)
	token, err := j.Claim("gateway", jobClaimedAt)
	if err != nil {
		t.Fatal(err)
	}
	id, secret, ok := ParseJobToken(token)
	if !ok || id != j.ID() || !j.MatchesSecret(secret) || j.MatchesSecret(secret+"x") {
		t.Fatalf("token %q did not round trip", token)
	}
	if _, err := j.Claim("gateway", jobClaimedAt); err == nil {
		t.Fatal("a running job was claimed twice")
	}
}
