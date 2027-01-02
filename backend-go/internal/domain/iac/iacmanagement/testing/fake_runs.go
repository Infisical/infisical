package iacmanagementtest

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
)

func isActive(status models.RunStatus) bool {
	switch status {
	case models.RunStatusPending, models.RunStatusPlanning, models.RunStatusNeedsConfirmation, models.RunStatusApplying:
		return true
	default:
		return false
	}
}

type fakeRuns struct{ f *Fake }

func (s fakeRuns) FindByID(_ context.Context, ref store.StackRef, id string) (*models.Run, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	if rec, ok := s.f.runs[id]; ok && rec.ProjectID == ref.ProjectID && rec.StackID == ref.StackID {
		return models.RestoreRun(rec), nil
	}
	return nil, nil //nolint:nilnil // see store
}

func newestFirst(a, b models.RunRecord) int {
	if c := b.CreatedAt.Compare(a.CreatedAt); c != 0 {
		return c
	}
	return strings.Compare(b.ID, a.ID)
}

func (s fakeRuns) filter(match func(models.RunRecord) bool) []models.RunRecord {
	var recs []models.RunRecord
	for _, rec := range s.f.runs {
		if match(rec) {
			recs = append(recs, rec)
		}
	}
	slices.SortFunc(recs, newestFirst)
	return recs
}

func restoreRuns(recs []models.RunRecord) []*models.Run {
	out := make([]*models.Run, len(recs))
	for i, rec := range recs {
		out[i] = models.RestoreRun(rec)
	}
	return out
}

func (s fakeRuns) List(_ context.Context, in store.RunListInput) ([]*models.Run, int, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	recs := s.filter(func(r models.RunRecord) bool {
		return r.ProjectID == in.ProjectID && r.StackID == in.StackID &&
			(len(in.Statuses) == 0 || slices.Contains(in.Statuses, r.Status))
	})
	total := len(recs)
	start := min(in.Offset, total)
	end := min(start+in.Limit, total)
	return restoreRuns(recs[start:end]), total, nil
}

func (s fakeRuns) FindLastApplied(_ context.Context, ref store.StackRef) (*models.Run, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	var best *models.RunRecord
	for _, rec := range s.f.runs {
		if rec.ProjectID != ref.ProjectID || rec.StackID != ref.StackID || rec.Status != models.RunStatusApplied {
			continue
		}
		if best == nil || best.FinishedAt != nil && (rec.FinishedAt == nil || rec.FinishedAt.After(*best.FinishedAt)) {
			r := rec
			best = &r
		}
	}
	if best == nil {
		return nil, nil //nolint:nilnil // see store
	}
	return models.RestoreRun(*best), nil
}

func (s fakeRuns) ListLatestByProjectID(_ context.Context, projectID string) ([]*models.Run, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	latest := map[string]models.RunRecord{}
	for _, rec := range s.filter(func(r models.RunRecord) bool { return r.ProjectID == projectID }) {
		if _, ok := latest[rec.StackID]; !ok {
			latest[rec.StackID] = rec
		}
	}
	recs := make([]models.RunRecord, 0, len(latest))
	for _, rec := range latest {
		recs = append(recs, rec)
	}
	slices.SortFunc(recs, func(a, b models.RunRecord) int { return strings.Compare(a.StackID, b.StackID) })
	return restoreRuns(recs), nil
}

func (s fakeRuns) CountActive(_ context.Context, stackID string, isPullRequest *bool) (int, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	n := 0
	for _, rec := range s.f.runs {
		if rec.StackID != stackID || !isActive(rec.Status) {
			continue
		}
		if isPullRequest != nil {
			isPR := rec.Trigger == models.RunTriggerPullRequest
			if isPR != *isPullRequest {
				continue
			}
			if isPR && s.stopping(rec.ID) {
				continue
			}
		}
		n++
	}
	return n, nil
}

func (s fakeRuns) stopping(runID string) bool {
	for _, job := range s.f.jobs {
		if job.RunID == runID && job.Status == models.RunJobStatusRunning && job.CancelRequestedAt != nil {
			return true
		}
	}
	return false
}

func (s fakeRuns) ListActiveForPullRequest(_ context.Context, stackID string, number int) ([]*models.Run, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return restoreRuns(s.filter(func(r models.RunRecord) bool {
		return r.StackID == stackID && r.Trigger == models.RunTriggerPullRequest && r.PullRequestNumber != nil &&
			*r.PullRequestNumber == number && isActive(r.Status)
	})), nil
}

func (s fakeRuns) FindActiveForCommit(_ context.Context, stackID string, trigger models.RunTrigger, commitSha string) (*models.Run, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	recs := s.filter(func(r models.RunRecord) bool {
		return r.StackID == stackID && r.Trigger == trigger && r.CommitSha == commitSha && isActive(r.Status)
	})
	if len(recs) == 0 {
		return nil, nil //nolint:nilnil // see store
	}
	return models.RestoreRun(recs[0]), nil
}

func (s fakeRuns) Insert(_ context.Context, run *models.Run) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	s.f.runs[run.ID()] = run.Record()
	return nil
}

func (s fakeRuns) Save(_ context.Context, run *models.Run) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	if old, ok := s.f.runs[run.ID()]; ok {
		rec := run.Record()
		rec.CreatedAt = old.CreatedAt
		s.f.runs[run.ID()] = rec
	}
	return nil
}

func (s fakeRuns) SavePlan(_ context.Context, runID string, plan store.RunPlan) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	if _, ok := s.f.runs[runID]; ok {
		s.f.plans[runID] = store.RunPlan{EncryptedPlanFile: slices.Clone(plan.EncryptedPlanFile),
			EncryptedPlanReview: slices.Clone(plan.EncryptedPlanReview)}
	}
	return nil
}

func (s fakeRuns) FindPlan(_ context.Context, runID string) (*store.RunPlan, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	if plan, ok := s.f.plans[runID]; ok {
		return &plan, nil
	}
	return nil, nil //nolint:nilnil // see store
}

func (s fakeRuns) FindPlanReview(_ context.Context, runID string) ([]byte, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.f.plans[runID].EncryptedPlanReview, nil
}

func (s fakeRuns) HasPlan(_ context.Context, runID string) (bool, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	_, ok := s.f.plans[runID]
	return ok, nil
}

type fakeJobs struct{ f *Fake }

func (s fakeJobs) find(id string) (*models.RunJob, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	if rec, ok := s.f.jobs[id]; ok {
		return models.RestoreRunJob(rec), nil
	}
	return nil, nil //nolint:nilnil // see store
}

func (s fakeJobs) FindByIDForUpdate(_ context.Context, id string) (*models.RunJob, error) {
	return s.find(id)
}
func (s fakeJobs) FindByID(_ context.Context, id string) (*models.RunJob, error) { return s.find(id) }

func oldestFirst(a, b models.RunJobRecord) int {
	if c := a.CreatedAt.Compare(b.CreatedAt); c != 0 {
		return c
	}
	return strings.Compare(a.ID, b.ID)
}

func (s fakeJobs) collect(match func(models.RunJobRecord) bool, order func(a, b models.RunJobRecord) int, limit int) []*models.RunJob {
	var recs []models.RunJobRecord
	for _, rec := range s.f.jobs {
		if match(rec) {
			recs = append(recs, rec)
		}
	}
	slices.SortFunc(recs, order)
	if limit >= 0 && len(recs) > limit {
		recs = recs[:limit]
	}
	out := make([]*models.RunJob, len(recs))
	for i, rec := range recs {
		out[i] = models.RestoreRunJob(rec)
	}
	return out
}

func (s fakeJobs) ListByRunID(_ context.Context, runID string) ([]*models.RunJob, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.collect(func(r models.RunJobRecord) bool { return r.RunID == runID }, oldestFirst, -1), nil
}

func (s fakeJobs) FindClaimable(_ context.Context, scope store.ExecutorScope, limit int) ([]*models.RunJob, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	executes := func(projectID string) bool {
		for _, st := range s.f.settings {
			if st.ProjectID != projectID {
				continue
			}
			return st.GatewayID != nil && *st.GatewayID == scope.GatewayID ||
				st.GatewayPoolID != nil && slices.Contains(scope.GatewayPoolIDs, *st.GatewayPoolID)
		}
		return false
	}
	return s.collect(func(r models.RunJobRecord) bool {
		stack, ok := s.f.stacks[r.StackID]
		if !ok || r.Status != models.RunJobStatusQueued || s.f.deletedProjs[r.ProjectID] || !executes(r.ProjectID) {
			return false
		}
		return r.IsSpeculative || stack.LockID == nil || stack.LockedByRunID != nil && *stack.LockedByRunID == r.RunID
	}, func(a, b models.RunJobRecord) int {
		if a.IsSpeculative != b.IsSpeculative {
			if a.IsSpeculative {
				return 1
			}
			return -1
		}
		return oldestFirst(a, b)
	}, limit), nil
}

func (s fakeJobs) FindWithExpiredLease(_ context.Context, now time.Time, limit int) ([]*models.RunJob, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.collect(func(r models.RunJobRecord) bool {
		return r.Status == models.RunJobStatusRunning && r.LeaseExpiresAt != nil && !r.LeaseExpiresAt.After(now)
	}, func(a, b models.RunJobRecord) int { return a.LeaseExpiresAt.Compare(*b.LeaseExpiresAt) }, limit), nil
}

func (s fakeJobs) Insert(_ context.Context, job *models.RunJob) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	s.f.jobs[job.ID()] = job.Record()
	return nil
}

func (s fakeJobs) Save(_ context.Context, job *models.RunJob) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	if old, ok := s.f.jobs[job.ID()]; ok {
		rec := job.Record()
		rec.RunID, rec.ProjectID, rec.StackID, rec.CreatedAt = old.RunID, old.ProjectID, old.StackID, old.CreatedAt
		s.f.jobs[job.ID()] = rec
	}
	return nil
}

func (s fakeJobs) RenewLease(_ context.Context, job *models.RunJob, now time.Time) (*models.RunJob, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	want := job.Record()
	rec, ok := s.f.jobs[want.ID]
	held := ok && rec.Status == models.RunJobStatusRunning && rec.TokenHash != nil && want.TokenHash != nil &&
		*rec.TokenHash == *want.TokenHash && rec.LeaseExpiresAt != nil && rec.LeaseExpiresAt.After(now)
	if !held {
		return nil, nil //nolint:nilnil // see store
	}
	if want.CancelRequestedAt != nil && rec.CancelRequestedAt == nil {
		rec.CancelRequestedAt = want.CancelRequestedAt
	}
	rec.LeaseExpiresAt = want.LeaseExpiresAt
	s.f.jobs[want.ID] = rec
	return models.RestoreRunJob(rec), nil
}

type fakeLogs struct{ f *Fake }

func (s fakeLogs) Append(_ context.Context, jobID string, chunk []byte) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	s.f.logs = append(s.f.logs, store.RunLogChunk{ID: strconv.Itoa(s.f.next()), JobID: jobID, EncryptedChunk: slices.Clone(chunk)})
	return nil
}

func (s fakeLogs) SizeByJobID(_ context.Context, jobID string) (int, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	n := 0
	for _, c := range s.f.logs {
		if c.JobID == jobID {
			n += len(c.EncryptedChunk)
		}
	}
	return n, nil
}

func (s fakeLogs) ListByRunID(_ context.Context, runID string, afterID *string, limit int) ([]store.RunLogChunk, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	after := -1
	if afterID != nil {
		if n, err := strconv.Atoi(*afterID); err == nil {
			after = n
		}
	}
	var out []store.RunLogChunk
	for _, c := range s.f.logs {
		id, err := strconv.Atoi(c.ID)
		if err != nil {
			continue
		}
		if job, ok := s.f.jobs[c.JobID]; ok && job.RunID == runID && id > after && len(out) < limit {
			out = append(out, c)
		}
	}
	return out, nil
}

type fakeVersions struct{ f *Fake }

func (s fakeVersions) FindByID(_ context.Context, ref store.StackRef, id string) (*models.StateVersionRecord, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	if v, ok := s.f.versions[id]; ok && v.rec.ProjectID == ref.ProjectID && v.rec.StackID == ref.StackID {
		rec := v.rec
		return &rec, nil
	}
	return nil, nil //nolint:nilnil // see store
}

func (s fakeVersions) FindLatestVersionNumber(_ context.Context, stackID string) (int, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	latest := 0
	for _, v := range s.f.versions {
		if v.rec.StackID == stackID {
			latest = max(latest, v.rec.Version)
		}
	}
	return latest, nil
}

func (s fakeVersions) List(_ context.Context, ref store.StackRef, limit, offset int) ([]models.StateVersionRecord, int, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	var recs []models.StateVersionRecord
	for _, v := range s.f.versions {
		if v.rec.ProjectID == ref.ProjectID && v.rec.StackID == ref.StackID {
			recs = append(recs, v.rec)
		}
	}
	slices.SortFunc(recs, func(a, b models.StateVersionRecord) int { return b.Version - a.Version })
	total := len(recs)
	start := min(offset, total)
	return recs[start:min(start+limit, total)], total, nil
}

func (s fakeVersions) FindEncryptedState(_ context.Context, id string) ([]byte, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.f.versions[id].state, nil
}

func (s fakeVersions) FindEncryptedSummary(_ context.Context, id string) ([]byte, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.f.versions[id].summary, nil
}

func (s fakeVersions) Insert(_ context.Context, v *models.StateVersionRecord, state, summary []byte) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	s.f.versions[v.ID] = fakeVersion{rec: *v, state: slices.Clone(state), summary: slices.Clone(summary)}
	return nil
}
