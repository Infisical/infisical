// Package store defines persistence for IaC management and its Postgres implementation.
//
// Every read and write of a stack's data names both the project and the stack: permissions are checked on the
// project, so a stack id from another project must find nothing.
package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
)

// One event is checked against at most this many projects, so no more than this can track one repository.
const MaxProjectsPerRepository = 100

// MaxStacksPerProject with the limit above bounds the runs one event can start.
const MaxStacksPerProject = 200

// StackLockKey is taken by every transaction that reads a stack's lock or state pointer in order to change either,
// before reading. The keys match the TS backend's, so both serialize on the same advisory locks.
func StackLockKey(stackID string) string { return "iac-stack:" + stackID }

// ProjectLockKey guards what a project holds as a whole: its executor, its repository connection and how many
// stacks it has. A transaction that needs both takes this one before a stack's.
func ProjectLockKey(projectID string) string { return "iac-project:" + projectID }

// VariablesLockKey is separate from the stack lock, so saving a variable never waits on a run.
func VariablesLockKey(scope VariableScope) string {
	if scope.StackID != nil {
		return "iac-variables:" + *scope.StackID
	}
	return "iac-variables:" + scope.ProjectID
}

// StackRef names a stack with its project.
type StackRef struct {
	ProjectID string
	StackID   string
}

// VariableScope is a project's own variables (StackID nil) or one stack's.
type VariableScope struct {
	ProjectID string
	StackID   *string
}

// ExecutorAssignment is a project whose runs execute on a gateway or pool; ExecutorID is the matching one.
type ExecutorAssignment struct {
	ProjectID  string
	OrgID      string
	ExecutorID string
}

// ExecutorColumn says whether ListByExecutors matches gateways or gateway pools.
type ExecutorColumn string

const (
	ExecutorGateway     ExecutorColumn = "gatewayId"
	ExecutorGatewayPool ExecutorColumn = "gatewayPoolId"
)

// Lookups return (nil, nil) when nothing matches; the service decides whether that is a NotFound.
type ProjectSettingsStore interface {
	FindByProjectID(ctx context.Context, projectID string) (*models.ProjectSettings, error)
	ListByExecutors(ctx context.Context, column ExecutorColumn, ids []string) ([]ExecutorAssignment, error)
	Insert(ctx context.Context, settings *models.ProjectSettings) error
	Save(ctx context.Context, settings *models.ProjectSettings) error
}

type StackStore interface {
	FindByID(ctx context.Context, ref StackRef) (*models.Stack, error)
	// ListByProjectID orders by name, then id.
	ListByProjectID(ctx context.Context, projectID string) ([]*models.Stack, error)
	CountByProjectID(ctx context.Context, projectID string) (int, error)
	// Insert and Save return a Conflict when the project already has a stack with that name.
	Insert(ctx context.Context, stack *models.Stack) error
	Save(ctx context.Context, stack *models.Stack) error
	// Delete removes the stack's runs, state versions and variables with it.
	Delete(ctx context.Context, stack *models.Stack) error
}

type VariableStore interface {
	// ListByScope orders by category, then key.
	ListByScope(ctx context.Context, scope VariableScope) ([]*models.Variable, error)
	// ListForStack returns the project's variables and the stack's own, which is everything a run can receive.
	ListForStack(ctx context.Context, ref StackRef) ([]*models.Variable, error)
	FindByID(ctx context.Context, scope VariableScope, id string) (*models.Variable, error)
	CountByScope(ctx context.Context, scope VariableScope) (int, error)
	// TotalValueBytesByScope is the stored size of the scope's values, leaving out exceptID when it is not empty.
	TotalValueBytesByScope(ctx context.Context, scope VariableScope, exceptID string) (int, error)
	// Insert and Save return a Conflict when the scope already has a variable with that key and category.
	Insert(ctx context.Context, variable *models.Variable) error
	Save(ctx context.Context, variable *models.Variable) error
	Delete(ctx context.Context, variable *models.Variable) error
}

// RunPlan is a run's encrypted plan file and the encrypted review built from it.
type RunPlan struct {
	EncryptedPlanFile   []byte
	EncryptedPlanReview []byte
}

// RunListInput pages a stack's runs, newest first.
type RunListInput struct {
	StackRef
	Statuses []models.RunStatus
	Limit    int
	Offset   int
}

type RunStore interface {
	FindByID(ctx context.Context, ref StackRef, id string) (*models.Run, error)
	List(ctx context.Context, in RunListInput) (runs []*models.Run, totalCount int, err error)
	FindLastApplied(ctx context.Context, ref StackRef) (*models.Run, error)
	// ListLatestByProjectID returns the most recent run of each of the project's stacks that has one.
	ListLatestByProjectID(ctx context.Context, projectID string) ([]*models.Run, error)
	// CountActive counts unfinished runs. isPullRequest nil counts all; pull-request runs are otherwise counted
	// apart from the rest, so a busy pull request never keeps a push or manual run out, and a pull-request run whose
	// job is already being stopped is not counted.
	CountActive(ctx context.Context, stackID string, isPullRequest *bool) (int, error)
	ListActiveForPullRequest(ctx context.Context, stackID string, pullRequestNumber int) ([]*models.Run, error)
	// FindActiveForCommit finds an unfinished run a webhook already started for this commit.
	FindActiveForCommit(ctx context.Context, stackID string, trigger models.RunTrigger, commitSha string) (*models.Run, error)
	Insert(ctx context.Context, run *models.Run) error
	Save(ctx context.Context, run *models.Run) error
	SavePlan(ctx context.Context, runID string, plan RunPlan) error
	FindPlan(ctx context.Context, runID string) (*RunPlan, error)
	// FindPlanReview reads only the review, which a run page polls: the plan file can be tens of megabytes.
	FindPlanReview(ctx context.Context, runID string) ([]byte, error)
	HasPlan(ctx context.Context, runID string) (bool, error)
}

// ExecutorScope is the gateway asking for work and the pools it belongs to.
type ExecutorScope struct {
	GatewayID      string
	GatewayPoolIDs []string
}

type RunJobStore interface {
	// FindByIDForUpdate locks the row for the rest of the transaction.
	FindByIDForUpdate(ctx context.Context, id string) (*models.RunJob, error)
	FindByID(ctx context.Context, id string) (*models.RunJob, error)
	ListByRunID(ctx context.Context, runID string) ([]*models.RunJob, error)
	// FindClaimable returns queued jobs this executor may run and that their stack's lock does not hold back,
	// speculative plans after the rest and each group oldest first. A plain read: the caller re-reads each under
	// the stack lock before claiming it.
	FindClaimable(ctx context.Context, scope ExecutorScope, limit int) ([]*models.RunJob, error)
	FindWithExpiredLease(ctx context.Context, now time.Time, limit int) ([]*models.RunJob, error)
	Insert(ctx context.Context, job *models.RunJob) error
	Save(ctx context.Context, job *models.RunJob) error
	// RenewLease writes only the lease and, if job asks for one, a cancel request, and only while the job is still
	// running under the same claim with an unexpired lease. Nil when it is not.
	RenewLease(ctx context.Context, job *models.RunJob, now time.Time) (*models.RunJob, error)
}

// RunLogChunk is one encrypted piece of a job's output. ID orders chunks within a run.
type RunLogChunk struct {
	ID             string
	JobID          string
	EncryptedChunk []byte
}

type RunLogStore interface {
	Append(ctx context.Context, jobID string, encryptedChunk []byte) error
	SizeByJobID(ctx context.Context, jobID string) (int, error)
	ListByRunID(ctx context.Context, runID string, afterID *string, limit int) ([]RunLogChunk, error)
}

type StateVersionStore interface {
	FindByID(ctx context.Context, ref StackRef, id string) (*models.StateVersionRecord, error)
	FindLatestVersionNumber(ctx context.Context, stackID string) (int, error)
	// List orders by version, newest first.
	List(ctx context.Context, ref StackRef, limit, offset int) (versions []models.StateVersionRecord, totalCount int, err error)
	FindEncryptedState(ctx context.Context, id string) ([]byte, error)
	// FindEncryptedSummary is nil for a version written before summaries were stored.
	FindEncryptedSummary(ctx context.Context, id string) ([]byte, error)
	Insert(ctx context.Context, version models.StateVersionRecord, encryptedState, encryptedSummary []byte) error
}

type VcsConnectionStore interface {
	FindByProjectID(ctx context.Context, projectID string) (*models.VcsConnection, error)
	// FindByRepository returns every project tracking the repository, oldest first, at most
	// MaxProjectsPerRepository. GitHub compares repository names without case.
	FindByRepository(ctx context.Context, repository string) ([]*models.VcsConnection, error)
	CountByRepository(ctx context.Context, repository string) (int, error)
	Insert(ctx context.Context, connection *models.VcsConnection) error
	Save(ctx context.Context, connection *models.VcsConnection) error
	Delete(ctx context.Context, connection *models.VcsConnection) error
}

// Locker takes a transaction-scoped advisory lock.
type Locker interface {
	Lock(ctx context.Context, key string) error
}

// Stores is everything the IaC services read and write, bound to one connection or transaction.
type Stores struct {
	ProjectSettings ProjectSettingsStore
	Stacks          StackStore
	Variables       VariableStore
	Runs            RunStore
	RunJobs         RunJobStore
	RunLogs         RunLogStore
	StateVersions   StateVersionStore
	VcsConnections  VcsConnectionStore
	Locks           Locker
}
