package service

import (
	"context"
	"fmt"
	"math"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	claimCandidates       = 10
	expiredLeasesPerSweep = 100
	// MaxLogChunkBytes bounds one log upload.
	MaxLogChunkBytes = 256 * 1024
	// A run controls what it prints, so what one job may store is bounded. Past it the run continues unlogged.
	maxJobLogBytes        = 64 * 1024 * 1024
	maxErrorMessageLength = 2000
)

var logLimitNotice = fmt.Sprintf("\n[The log reached the %d MB limit. Later output was not kept.]\n", maxJobLogBytes/(1024*1024))

// JobSpec is what an executor needs to run a claimed job.
type JobSpec struct {
	JobID         string
	RunID         string
	ProjectID     string
	StackID       string
	Type          models.RunJobType
	IsSpeculative bool
	IsDestroy     bool
	Engine        models.Engine
	EngineVersion string
	CustomImage   *string
	CustomCommand *string
	WorkingDir    string
	LeaseSeconds  int
	// How long the job may run from its claim. The executor stops it then even if it cannot reach Infisical.
	MaxDurationSeconds int
	// Tells the executor this server shows the engine's colors, so it can leave them in the logs it uploads.
	SupportsColoredLogs bool
}

// ClaimedJob is a job given to an executor, with the token that is its only credential.
type ClaimedJob struct {
	Token string
	Spec  JobSpec
}

// JobVariable is a variable as a run receives it, decrypted.
type JobVariable struct {
	Key         string
	Value       string
	Category    models.VariableCategory
	IsSensitive bool
	IsHcl       bool
}

// JobSource is the commit a job runs.
type JobSource struct {
	ProjectID  string
	Repository *string
	Branch     string
	CommitSha  string
}

// JobResult is how an executor says a job ended.
type JobResult struct {
	ExitCode     int
	ErrorMessage string
}

func refOfJob(job *models.RunJob) store.StackRef {
	return store.StackRef{ProjectID: job.ProjectID(), StackID: job.StackID()}
}

func truncateMessage(message string) string {
	runes := []rune(message)
	if len(runes) > maxErrorMessageLength {
		return string(runes[:maxErrorMessageLength])
	}
	return message
}

func invalidJobToken() error { return errutil.Unauthorized("Invalid job token") }

// primary reads with the transaction's connection: a job is read moments after it was claimed and state moments after
// it was written, before a replica has either.
func (s *Service) primary(ctx context.Context, read func(st store.Stores) error) error {
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error { return read(st) })
}

// authenticateWith refuses an unknown job and a wrong secret the same way, so a token cannot probe for jobs.
func (s *Service) authenticateWith(ctx context.Context, jobs store.RunJobStore, token string) (*models.RunJob, error) {
	jobID, secret, ok := models.ParseJobToken(token)
	if !ok {
		return nil, invalidJobToken()
	}
	job, err := jobs.FindByID(ctx, jobID)
	if err != nil {
		return nil, err
	}
	if job == nil || !job.MatchesSecret(secret) {
		return nil, invalidJobToken()
	}
	if err := job.AssertActive(s.deps.Now()); err != nil {
		return nil, err
	}
	return job, nil
}

func (s *Service) authenticate(ctx context.Context, token string) (*models.RunJob, error) {
	var job *models.RunJob
	err := s.primary(ctx, func(st store.Stores) error {
		var err error
		job, err = s.authenticateWith(ctx, st.RunJobs, token)
		return err
	})
	return job, err
}

// AssertActiveJob refuses a token that is not a running job's, for a route to call before it reads a large body.
func (s *Service) AssertActiveJob(ctx context.Context, token string) error {
	_, err := s.authenticate(ctx, token)
	return err
}

// ClaimJob returns nil when nothing is waiting for this executor.
func (s *Service) ClaimJob(ctx context.Context, scope store.ExecutorScope) (*ClaimedJob, error) {
	candidates, err := s.deps.Stores.RunJobs.FindClaimable(ctx, scope, claimCandidates)
	if err != nil {
		return nil, err
	}
	for _, candidate := range candidates {
		claimed, err := s.tryClaim(ctx, candidate, scope)
		if err != nil || claimed != nil {
			return claimed, err
		}
	}
	return nil, nil
}

// tryClaim checks again, under the stack's lock, everything the candidate list implied: another executor may have
// claimed the job, or another run may have taken the lock, since.
func (s *Service) tryClaim(ctx context.Context, candidate *models.RunJob, scope store.ExecutorScope) (*ClaimedJob, error) {
	var claimed *ClaimedJob
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		ref := refOfJob(candidate)
		if err := st.Locks.Lock(ctx, store.StackLockKey(ref.StackID)); err != nil {
			return err
		}
		stack, err := st.Stacks.FindByID(ctx, ref)
		if err != nil || stack == nil {
			return err
		}
		job, err := st.RunJobs.FindByID(ctx, candidate.ID())
		if err != nil || job == nil || !job.IsQueued() {
			return err
		}
		settings, err := st.ProjectSettings.FindByProjectID(ctx, job.ProjectID())
		if err != nil || settings == nil || !settings.MayBeRunBy(scope.GatewayID, scope.GatewayPoolIDs) {
			return err
		}
		run, err := findRun(ctx, &st, ref, job.RunID())
		if err != nil {
			return err
		}
		now := s.deps.Now()
		if !job.IsSpeculative() {
			if !stack.CanBeLockedByRun(run.ID()) {
				return nil
			}
			// An apply only ever runs while its run still holds the lock from its plan.
			if job.Type() == models.RunJobTypeApply && !stack.IsHeldByRun(run.ID()) {
				return nil
			}
			if err := stack.LockForRun(run.ID(), now); err != nil {
				return err
			}
			if err := st.Stacks.Save(ctx, stack); err != nil {
				return err
			}
		}
		if job.Type() == models.RunJobTypePlan {
			if err := run.StartPlanning(now); err != nil {
				return err
			}
			if err := st.Runs.Save(ctx, run); err != nil {
				return err
			}
		}
		token, err := job.Claim(scope.GatewayID, now)
		if err != nil {
			return err
		}
		if err := st.RunJobs.Save(ctx, job); err != nil {
			return err
		}
		rec := run.Record()
		claimed = &ClaimedJob{Token: token, Spec: JobSpec{
			JobID: job.ID(), RunID: run.ID(), ProjectID: job.ProjectID(), StackID: job.StackID(), Type: job.Type(),
			IsSpeculative: job.IsSpeculative(), IsDestroy: rec.Kind == models.RunKindDestroy,
			Engine: rec.Engine, EngineVersion: rec.EngineVersion, CustomImage: rec.CustomImage,
			CustomCommand: rec.CustomCommand, WorkingDir: rec.WorkingDir,
			LeaseSeconds:       int(math.Round(job.Record().LeaseExpiresAt.Sub(now).Seconds())),
			MaxDurationSeconds: int(job.MaxDuration().Seconds()), SupportsColoredLogs: true,
		}}
		return nil
	})
	return claimed, err
}

// Heartbeat renews the lease; the executor stops the run when cancelRequested comes back true. It takes no stack
// lock: every running job calls it about once a second, and the conditional update is what keeps it from racing the
// sweep that expires leases.
func (s *Service) Heartbeat(ctx context.Context, token string) (cancelRequested bool, err error) {
	job, err := s.authenticate(ctx, token)
	if err != nil {
		return false, err
	}
	now := s.deps.Now()
	if err := job.RenewLease(now); err != nil {
		return false, err
	}
	renewed, err := s.deps.Stores.RunJobs.RenewLease(ctx, job, now)
	if err != nil {
		return false, err
	}
	if renewed == nil {
		return false, errutil.Unauthorized("This job is no longer running or its lease has expired")
	}
	return renewed.IsCancelRequested(), nil
}

// AppendLogs stores a chunk of the job's output, then renews the lease like Heartbeat.
func (s *Service) AppendLogs(ctx context.Context, token string, chunk []byte) (cancelRequested bool, err error) {
	if len(chunk) > MaxLogChunkBytes {
		return false, errutil.BadRequest("A log chunk cannot be larger than %d KB", MaxLogChunkBytes/1024)
	}
	job, err := s.authenticate(ctx, token)
	if err != nil {
		return false, err
	}
	if len(chunk) > 0 {
		stored, err := s.deps.Stores.RunLogs.SizeByJobID(ctx, job.ID())
		if err != nil {
			return false, err
		}
		if stored < maxJobLogBytes {
			kept := chunk
			if stored+len(chunk) >= maxJobLogBytes {
				kept = append(append([]byte{}, chunk...), logLimitNotice...)
			}
			cipher, err := s.deps.Ciphers.ProjectCipher(ctx, job.ProjectID())
			if err != nil {
				return false, err
			}
			encrypted, err := cipher.Encrypt(kept)
			if err != nil {
				return false, err
			}
			if err := s.deps.Stores.RunLogs.Append(ctx, job.ID(), encrypted); err != nil {
				return false, err
			}
		}
	}
	return s.Heartbeat(ctx, token)
}

// JobSource is the commit the job's run was queued for.
func (s *Service) JobSource(ctx context.Context, token string) (*JobSource, error) {
	var source *JobSource
	err := s.primary(ctx, func(st store.Stores) error {
		job, err := s.authenticateWith(ctx, st.RunJobs, token)
		if err != nil {
			return err
		}
		run, err := st.Runs.FindByID(ctx, refOfJob(job), job.RunID())
		if err != nil {
			return err
		}
		if run == nil {
			return errutil.Unauthorized("This job's run no longer exists")
		}
		rec := run.Record()
		source = &JobSource{ProjectID: job.ProjectID(), Repository: rec.Repository, Branch: rec.Branch, CommitSha: rec.CommitSha}
		return nil
	})
	return source, err
}

// JobVariables are the variables the job's stack receives, the stack's own replacing the project's of the same key.
func (s *Service) JobVariables(ctx context.Context, token string) ([]JobVariable, error) {
	var variables []*models.Variable
	var job *models.RunJob
	err := s.primary(ctx, func(st store.Stores) error {
		var err error
		if job, err = s.authenticateWith(ctx, st.RunJobs, token); err != nil {
			return err
		}
		variables, err = st.Variables.ListForStack(ctx, refOfJob(job))
		return err
	})
	if err != nil {
		return nil, err
	}
	cipher, err := s.deps.Ciphers.ProjectCipher(ctx, job.ProjectID())
	if err != nil {
		return nil, err
	}
	out := []JobVariable{}
	for _, variable := range models.EffectiveVariables(variables) {
		plain, err := cipher.Decrypt(variable.EncryptedValue())
		if err != nil {
			return nil, err
		}
		out = append(out, JobVariable{
			Key: variable.Key(), Value: string(plain), Category: variable.Category(),
			IsSensitive: variable.IsSensitive(), IsHcl: variable.IsHcl(),
		})
	}
	return out, nil
}

// UploadPlan decrypts and reduces the plan to its review before taking the stack's lock.
func (s *Service) UploadPlan(ctx context.Context, token string, planFile, planJSON []byte) error {
	job, err := s.authenticate(ctx, token)
	if err != nil {
		return err
	}
	if job.Type() != models.RunJobTypePlan {
		return errutil.BadRequest("Only a plan job can upload a plan")
	}
	if len(planFile)+len(planJSON) > models.PlanMaxBytes {
		return errutil.BadRequest("The plan is larger than the %d MB limit", models.PlanMaxBytes/(1024*1024))
	}
	cipher, err := s.deps.Ciphers.ProjectCipher(ctx, job.ProjectID())
	if err != nil {
		return err
	}
	secrets, err := s.sensitiveVariableValues(ctx, cipher, refOfJob(job))
	if err != nil {
		return err
	}
	plan, err := models.ParsePlanDocument(planJSON)
	if err != nil {
		return err
	}
	if err := plan.AssertWithinStateLimit(); err != nil {
		return err
	}
	review := plan.Review(secrets).Serialize()
	encryptedPlanFile, err := cipher.Encrypt(planFile)
	if err != nil {
		return err
	}
	encryptedPlanReview, err := cipher.Encrypt(review)
	if err != nil {
		return err
	}
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		if _, err := lockStack(ctx, &st, refOfJob(job)); err != nil {
			return err
		}
		if _, err := s.authenticateWith(ctx, st.RunJobs, token); err != nil {
			return err
		}
		// A run is planned once; a second upload would only replace what a reviewer may already be reading.
		hasPlan, err := st.Runs.HasPlan(ctx, job.RunID())
		if err != nil {
			return err
		}
		if hasPlan {
			return errutil.Conflict("This run's plan was already uploaded")
		}
		return st.Runs.SavePlan(ctx, job.RunID(), store.RunPlan{EncryptedPlanFile: encryptedPlanFile, EncryptedPlanReview: encryptedPlanReview})
	})
}

// PlanFile is the binary plan an apply job applies.
func (s *Service) PlanFile(ctx context.Context, token string) ([]byte, error) {
	var plan *store.RunPlan
	var job *models.RunJob
	err := s.primary(ctx, func(st store.Stores) error {
		var err error
		if job, err = s.authenticateWith(ctx, st.RunJobs, token); err != nil {
			return err
		}
		if job.Type() != models.RunJobTypeApply {
			return errutil.BadRequest("Only an apply job can download the plan")
		}
		plan, err = st.Runs.FindPlan(ctx, job.RunID())
		return err
	})
	if err != nil {
		return nil, err
	}
	if plan == nil {
		return nil, errutil.Conflict("This run has no saved plan")
	}
	cipher, err := s.deps.Ciphers.ProjectCipher(ctx, job.ProjectID())
	if err != nil {
		return nil, err
	}
	return cipher.Decrypt(plan.EncryptedPlanFile)
}

// ReportResult ends the job, and with a plan decides what the run does next.
func (s *Service) ReportResult(ctx context.Context, token string, result JobResult) (*models.Run, error) {
	var peek *models.RunJob
	var encryptedReview []byte
	err := s.primary(ctx, func(st store.Stores) error {
		var err error
		if peek, err = s.authenticateWith(ctx, st.RunJobs, token); err != nil {
			return err
		}
		if peek.Type() == models.RunJobTypePlan {
			encryptedReview, err = st.Runs.FindPlanReview(ctx, peek.RunID())
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	var review *models.PlanReview
	if encryptedReview != nil {
		cipher, err := s.deps.Ciphers.ProjectCipher(ctx, peek.ProjectID())
		if err != nil {
			return nil, err
		}
		raw, err := cipher.Decrypt(encryptedReview)
		if err != nil {
			return nil, err
		}
		if review, err = models.ParsePlanReview(raw); err != nil {
			return nil, err
		}
	}

	var ended *models.Run
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		stack, err := lockStack(ctx, &st, refOfJob(peek))
		if err != nil {
			return err
		}
		job, err := s.authenticateWith(ctx, st.RunJobs, token)
		if err != nil {
			return err
		}
		run, err := findRun(ctx, &st, refOfJob(job), job.RunID())
		if err != nil {
			return err
		}
		ended = run
		now := s.deps.Now()
		stack.ReleaseEngineLock(run.ID())

		// An apply that completed despite the request did change the infrastructure, so it is recorded as applied.
		completedApply := job.Type() == models.RunJobTypeApply && result.ExitCode == 0
		if job.IsCancelRequested() && !completedApply {
			if job.WasStoppedAtDeadline() {
				run.Fail(job.TimeoutMessage(), now)
				return endRun(ctx, &st, stack, run, now, false)
			}
			job.Cancel(now)
			if err := st.RunJobs.Save(ctx, job); err != nil {
				return err
			}
			if err := run.Cancel(now, ""); err != nil {
				return err
			}
			return endRun(ctx, &st, stack, run, now, true)
		}

		if err := job.Finish(result.ExitCode, now); err != nil {
			return err
		}
		if err := st.RunJobs.Save(ctx, job); err != nil {
			return err
		}
		if result.ExitCode != 0 {
			message := result.ErrorMessage
			if message == "" {
				message = fmt.Sprintf("The %s exited with code %d", job.Type(), result.ExitCode)
			}
			run.Fail(truncateMessage(message), now)
			return endRun(ctx, &st, stack, run, now, false)
		}
		if job.Type() == models.RunJobTypeApply {
			if err := run.FinishApply(now); err != nil {
				return err
			}
			return endRun(ctx, &st, stack, run, now, false)
		}
		if review == nil {
			run.Fail("The plan finished without uploading its result", now)
			return endRun(ctx, &st, stack, run, now, false)
		}
		outcome, err := run.FinishPlan(review.Changes, review.NeedsApply, stack.CurrentStateVersionID(), now)
		if err != nil {
			return err
		}
		if outcome == models.PlanOutcomeFinished {
			return endRun(ctx, &st, stack, run, now, false)
		}
		if err := st.Runs.Save(ctx, run); err != nil {
			return err
		}
		if err := st.Stacks.Save(ctx, stack); err != nil {
			return err
		}
		if outcome == models.PlanOutcomeApply {
			return st.RunJobs.Insert(ctx, models.NewRunJob(run.ID(), run.ProjectID(), run.StackID(), models.RunJobTypeApply, false, now))
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return ended, nil
}

// JobState is the stack's current state, nil when it has none yet.
func (s *Service) JobState(ctx context.Context, token string) ([]byte, error) {
	var job *models.RunJob
	var encrypted []byte
	err := s.primary(ctx, func(st store.Stores) error {
		var err error
		if job, err = s.authenticateWith(ctx, st.RunJobs, token); err != nil {
			return err
		}
		stack, err := st.Stacks.FindByID(ctx, refOfJob(job))
		if err != nil || stack == nil || stack.CurrentStateVersionID() == nil {
			return err
		}
		encrypted, err = st.StateVersions.FindEncryptedState(ctx, *stack.CurrentStateVersionID())
		return err
	})
	if err != nil || encrypted == nil {
		return nil, err
	}
	cipher, err := s.deps.Ciphers.ProjectCipher(ctx, job.ProjectID())
	if err != nil {
		return nil, err
	}
	return cipher.Decrypt(encrypted)
}

func assertMayWriteState(job *models.RunJob) error {
	if job.IsSpeculative() || job.Type() != models.RunJobTypeApply {
		return errutil.BadRequest("Only an apply can write the stack's state")
	}
	return nil
}

// WriteState stores a new state version from an apply. Reading and encrypting happen before the stack's lock.
func (s *Service) WriteState(ctx context.Context, token string, raw []byte, engineLockID *string) error {
	peek, err := s.authenticate(ctx, token)
	if err != nil {
		return err
	}
	if err := assertMayWriteState(peek); err != nil {
		return err
	}
	cipher, err := s.deps.Ciphers.ProjectCipher(ctx, peek.ProjectID())
	if err != nil {
		return err
	}
	secrets, err := s.sensitiveVariableValues(ctx, cipher, refOfJob(peek))
	if err != nil {
		return err
	}
	document, err := models.ReadStateForStorage(raw, false, secrets)
	if err != nil {
		return err
	}
	encryptedState, err := cipher.Encrypt(raw)
	if err != nil {
		return err
	}
	encryptedSummary, err := cipher.Encrypt(document.Summary.Serialize())
	if err != nil {
		return err
	}
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		ref := refOfJob(peek)
		stack, err := lockStack(ctx, &st, ref)
		if err != nil {
			return err
		}
		// Re-read under the lock: this is the check that keeps an expired or force-unlocked run from writing.
		job, err := s.authenticateWith(ctx, st.RunJobs, token)
		if err != nil {
			return err
		}
		if err := assertMayWriteState(job); err != nil {
			return err
		}
		if currentID := stack.CurrentStateVersionID(); currentID != nil {
			current, err := st.StateVersions.FindByID(ctx, ref, *currentID)
			if err != nil {
				return err
			}
			// The engine writes the same state more than once during an apply.
			if current != nil && current.Checksum == document.Checksum {
				return stack.AssertHeldByRun(job.RunID())
			}
		}
		previous, err := st.StateVersions.FindLatestVersionNumber(ctx, ref.StackID)
		if err != nil {
			return err
		}
		runID := job.RunID()
		version := models.NewStateVersion(models.NewStateVersionInput{
			ProjectID: ref.ProjectID, StackID: ref.StackID, PreviousVersion: previous, RunID: &runID,
			Checksum: document.Checksum, Lineage: document.Lineage, ResourceCount: document.ResourceCount,
			SizeBytes: document.SizeBytes, Now: s.deps.Now(),
		})
		if err := stack.RecordStateFromRun(runID, version.ID, engineLockID); err != nil {
			return err
		}
		if err := st.StateVersions.Insert(ctx, &version, encryptedState, encryptedSummary); err != nil {
			return err
		}
		return st.Stacks.Save(ctx, stack)
	})
}

// LockState takes the engine's lock for the job's run. It returns the lock someone else holds, or nil when taken.
func (s *Service) LockState(ctx context.Context, token, lockID string, info map[string]any) (*models.EngineLock, error) {
	peek, err := s.authenticate(ctx, token)
	if err != nil {
		return nil, err
	}
	var conflict *models.EngineLock
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		stack, err := lockStack(ctx, &st, refOfJob(peek))
		if err != nil {
			return err
		}
		job, err := s.authenticateWith(ctx, st.RunJobs, token)
		if err != nil {
			return err
		}
		// A speculative plan holds no stack lock, so it has nothing to lock: it reads state and writes none.
		if job.IsSpeculative() {
			return nil
		}
		if conflict, err = stack.AcquireEngineLock(job.RunID(), lockID, info); err != nil || conflict != nil {
			return err
		}
		return st.Stacks.Save(ctx, stack)
	})
	return conflict, err
}

// UnlockState releases the engine's lock the job's run holds.
func (s *Service) UnlockState(ctx context.Context, token string) error {
	peek, err := s.authenticate(ctx, token)
	if err != nil {
		return err
	}
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
		stack, err := lockStack(ctx, &st, refOfJob(peek))
		if err != nil {
			return err
		}
		job, err := s.authenticateWith(ctx, st.RunJobs, token)
		if err != nil {
			return err
		}
		stack.ReleaseEngineLock(job.RunID())
		return st.Stacks.Save(ctx, stack)
	})
}

// ExpireLeases ends every job whose executor stopped renewing its lease, and with it the run. It returns the runs
// that ended.
func (s *Service) ExpireLeases(ctx context.Context) ([]*models.Run, error) {
	expired, err := s.deps.Stores.RunJobs.FindWithExpiredLease(ctx, s.deps.Now(), expiredLeasesPerSweep)
	if err != nil {
		return nil, err
	}
	var ended []*models.Run
	for _, candidate := range expired {
		var run *models.Run
		err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Stores, _ *pgtx.Tx) error {
			ref := refOfJob(candidate)
			if err := st.Locks.Lock(ctx, store.StackLockKey(ref.StackID)); err != nil {
				return err
			}
			// A stack deleted since the scan took its jobs with it, which is no reason to stop the sweep.
			stack, err := st.Stacks.FindByID(ctx, ref)
			if err != nil || stack == nil {
				return err
			}
			// The row lock orders this against a heartbeat's conditional renewal.
			job, err := st.RunJobs.FindByIDForUpdate(ctx, candidate.ID())
			now := s.deps.Now()
			if err != nil || job == nil || !job.IsLeaseExpired(now) {
				return err
			}
			found, err := findRun(ctx, &st, ref, job.RunID())
			if err != nil {
				return err
			}
			message := job.TimeoutMessage()
			if !job.IsPastDeadline(now) {
				advice := "Start the run again."
				if job.Type() == models.RunJobTypeApply {
					advice = "Some resources may have been changed: review the state before starting another run."
				}
				message = fmt.Sprintf("The executor stopped reporting during the %s. %s", job.Type(), advice)
			}
			found.Fail(message, now)
			run = found
			return endRun(ctx, &st, stack, found, now, false)
		})
		if err != nil {
			return ended, err
		}
		if run != nil {
			ended = append(ended, run)
		}
	}
	return ended, nil
}
