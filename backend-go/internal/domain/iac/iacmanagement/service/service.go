// Package service holds IaC management's use cases: a project's executor settings, its stacks and their locks.
// Spec: backend/src/domains/iac/iac-management/ee/services.
//
// Permission checks run before lookups, in the TS order, because that order decides 403 against 404. Every
// transaction takes its advisory locks before reading what it changes (see lockStack).
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Subjects and actions of the IaC project permissions.
const (
	SubjectRuns      = "iac-runs"
	SubjectVariables = "iac-variables"
	SubjectState     = "iac-state"
	SubjectSettings  = "iac-settings"

	ActionRead              = "read"
	ActionEdit              = "edit"
	ActionCreate            = "create"
	ActionDelete            = "delete"
	ActionPlan              = "plan"
	ActionApply             = "apply"
	ActionCancel            = "cancel"
	ActionManageEnvironment = "manage-environment"
	ActionReadRaw           = "read-raw"
	ActionLock              = "lock"
	ActionForceUnlock       = "force-unlock"
	ActionImport            = "import"
)

// ProjectPermission is what an actor may do in one IaC project.
type ProjectPermission interface {
	// Assert returns a PermissionDenied error unless the actor may perform action on subject.
	Assert(action, subject string) error
	Can(action, subject string) bool
	OrgID() string
}

// Cipher encrypts with a project's data key, the key its secrets use, so an external KMS configured for the project
// covers IaC data too.
type Cipher interface {
	Encrypt(plainText []byte) ([]byte, error)
	Decrypt(cipherTextBlob []byte) ([]byte, error)
}

// Ciphers opens a project's data key. It can be a remote call, so it is never made inside a transaction.
type Ciphers interface {
	ProjectCipher(ctx context.Context, projectID string) (Cipher, error)
}

// RunReporter tells the repository a run came from how it went. It logs and swallows its own failures.
type RunReporter interface {
	ReportRun(ctx context.Context, run *models.Run)
}

// Permission resolves an actor's IaC permission in a project. It refuses a project that is not an IaC project.
type Permission interface {
	IacPermission(ctx context.Context, actor *auth.Identity, projectID string) (ProjectPermission, error)
}

type Deps struct {
	// Stores reads outside a transaction.
	Stores       store.Stores
	Tx           pgtx.Runner[store.Stores]
	Permission   Permission
	Gateways     Gateways
	Reporter     RunReporter
	Ciphers      Ciphers
	Repositories RepositoryAccess
	Now          func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger.With(slog.String("service", "iac-management")), deps: deps}
}

// userIDOf is the user behind the actor; runs, locks and state versions record no one for any other actor.
func userIDOf(actor *auth.Identity) string {
	if actor.Actor == auth.ActorTypeUser {
		return actor.ActorID.String()
	}
	return ""
}

// lockStack takes the stack's lock, then reads the stack. Reading first would let another transaction change the
// lock holder between the read and the write.
func lockStack(ctx context.Context, st *store.Stores, ref store.StackRef) (*models.Stack, error) {
	if err := st.Locks.Lock(ctx, store.StackLockKey(ref.StackID)); err != nil {
		return nil, err
	}
	stack, err := st.Stacks.FindByID(ctx, ref)
	if err != nil {
		return nil, err
	}
	if stack == nil {
		return nil, errutil.NotFound("Stack '%s' not found", ref.StackID)
	}
	return stack, nil
}

// lockOrCreateProjectSettings stores a project's settings on their first write, so that reading them never writes.
func lockOrCreateProjectSettings(ctx context.Context, st *store.Stores, projectID, orgID string) (*models.ProjectSettings, error) {
	if err := st.Locks.Lock(ctx, store.ProjectLockKey(projectID)); err != nil {
		return nil, err
	}
	existing, err := st.ProjectSettings.FindByProjectID(ctx, projectID)
	if err != nil || existing != nil {
		return existing, err
	}
	settings := models.NewProjectSettings(projectID, orgID)
	return settings, st.ProjectSettings.Insert(ctx, settings)
}

// endRun is every way a run ends, so the stack's lock is given back exactly when the run stops being able to write
// state: its unfinished jobs end first, which is what makes their tokens stop working.
func findRun(ctx context.Context, st *store.Stores, ref store.StackRef, runID string) (*models.Run, error) {
	run, err := st.Runs.FindByID(ctx, ref, runID)
	if err != nil {
		return nil, err
	}
	if run == nil {
		return nil, errutil.NotFound("Run '%s' not found", runID)
	}
	return run, nil
}

func endRun(ctx context.Context, st *store.Stores, stack *models.Stack, run *models.Run, now time.Time, cancel bool) error {
	jobs, err := st.RunJobs.ListByRunID(ctx, run.ID())
	if err != nil {
		return err
	}
	for _, job := range jobs {
		if !job.IsQueued() && !job.IsRunning() {
			continue
		}
		if cancel {
			job.Cancel(now)
		} else {
			message := "The run ended"
			if m := run.Record().ErrorMessage; m != nil {
				message = *m
			}
			job.Fail(message, now)
		}
		if err := st.RunJobs.Save(ctx, job); err != nil {
			return err
		}
	}
	if err := st.Runs.Save(ctx, run); err != nil {
		return err
	}
	if stack.ReleaseRun(run.ID()) {
		return st.Stacks.Save(ctx, stack)
	}
	return nil
}
