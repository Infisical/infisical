package service

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/github"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	maxRunMessageLength = 512
	claimReportWait     = 10 * time.Second
)

// RepositoryClient calls the provider for one connected repository's installation.
type RepositoryClient interface {
	BranchHead(ctx context.Context, repository, branch string) (*github.BranchHead, error)
	PullRequestHead(ctx context.Context, repository string, number int) (string, error)
	PullRequestChangedPaths(ctx context.Context, repository string, number int) ([]string, error)
	ArchiveURL(ctx context.Context, repository, commitSha string) (string, error)
	SetCommitStatus(ctx context.Context, repository, commitSha string, status github.CommitStatus) error
	CommentOnPullRequest(ctx context.Context, repository string, number int, body string) error
}

// GitHubApps reaches the GitHub IaC app connection a project's repository was connected with.
type GitHubApps interface {
	// Client returns a nil client when the app connection was removed or is not a GitHub IaC connection.
	Client(ctx context.Context, appConnectionID string) (client RepositoryClient, orgID string, err error)
	// InstallationID is "" when the app connection was removed or is not a GitHub IaC connection.
	InstallationID(ctx context.Context, appConnectionID string, fromPrimary bool) (string, error)
	// WebhookSecret is "" when none is configured.
	WebhookSecret(ctx context.Context) (string, error)
}

// ExecutorGateways finds the gateway claiming jobs and the pools it belongs to.
type ExecutorGateways interface {
	AssertCanRunGateways(ctx context.Context, actor *auth.Identity) error
	// GatewayIDOf is "" when the actor is, or runs, no gateway of its organization.
	GatewayIDOf(ctx context.Context, actor *auth.Identity) (string, error)
	// PoolIDsForGateway reads the primary: a gateway taken out of a pool must stop claiming its jobs at once.
	PoolIDsForGateway(ctx context.Context, gatewayID string) ([]string, error)
}

var commitStatuses = map[models.RunStatus]struct {
	state       github.CommitState
	description string
}{
	models.RunStatusPending:            {github.CommitStatePending, "Waiting for an executor"},
	models.RunStatusPlanning:           {github.CommitStatePending, "Planning"},
	models.RunStatusNeedsConfirmation:  {github.CommitStatePending, "Plan finished, waiting for confirmation"},
	models.RunStatusApplying:           {github.CommitStatePending, "Applying"},
	models.RunStatusApplied:            {github.CommitStateSuccess, "Applied"},
	models.RunStatusPlannedAndFinished: {github.CommitStateSuccess, "Plan finished"},
	models.RunStatusErrored:            {github.CommitStateFailure, "Run failed"},
	models.RunStatusDiscarded:          {github.CommitStateError, "Run discarded"},
	models.RunStatusCanceled:           {github.CommitStateError, "Run canceled"},
}

// commitStatusContext uses the stack's ID, not its name: a rename between two reports would leave the first status
// pending forever.
func commitStatusContext(stackID string) string { return "infisical/iac/" + stackID }

func firstLine(message string) string {
	line, _, _ := strings.Cut(message, "\n")
	return truncateUTF16(line, maxRunMessageLength)
}

// truncateUTF16 cuts at n UTF-16 code units, the length the TS backend counts.
func truncateUTF16(s string, n int) string {
	units := 0
	for i, r := range s {
		width := 1
		if r >= 0x10000 {
			width = 2
		}
		if units+width > n {
			return s[:i]
		}
		units += width
	}
	return s
}

func planSummary(rec models.RunRecord) string {
	value := func(n *int) int {
		if n == nil {
			return 0
		}
		return *n
	}
	return fmt.Sprintf("%d to add, %d to change, %d to destroy", value(rec.ResourcesToAdd), value(rec.ResourcesToChange), value(rec.ResourcesToDestroy))
}

func (s *Service) repositoryClient(ctx context.Context, connection *models.VcsConnection) (RepositoryClient, string, error) {
	client, orgID, err := s.deps.GitHub.Client(ctx, connection.AppConnectionID())
	if err != nil {
		return nil, "", err
	}
	if client == nil {
		return nil, "", errutil.BadRequest("The GitHub connection this project used was removed. Connect the repository again in Settings.")
	}
	return client, orgID, nil
}

func (s *Service) runURL(orgID string, rec models.RunRecord) string {
	if s.deps.SiteURL == "" {
		return ""
	}
	return fmt.Sprintf("%s/organizations/%s/projects/infra-management/%s/stacks/%s/runs/%s", s.deps.SiteURL, orgID, rec.ProjectID, rec.StackID, rec.ID)
}

// StartRun queues a manual run of the commit at the head of the stack's branch, or of branch when given.
func (s *Service) StartRun(ctx context.Context, actor *auth.Identity, ref store.StackRef, kind models.RunKind, message string, branch *string) (*models.Run, error) {
	connection, err := s.VcsConnection(ctx, actor, ref.ProjectID)
	if err != nil {
		return nil, err
	}
	if connection == nil {
		return nil, errutil.BadRequest("Connect a GitHub repository in the project's settings before starting a run.")
	}
	stack, err := s.FindStackForProject(ctx, ref)
	if err != nil {
		return nil, err
	}
	client, _, err := s.repositoryClient(ctx, connection)
	if err != nil {
		return nil, err
	}
	target := stack.TrackedBranch(connection.Branch())
	if branch != nil {
		target = *branch
	}
	head, err := client.BranchHead(ctx, connection.Repository(), target)
	if err != nil {
		return nil, err
	}
	if message == "" {
		message = firstLine(head.Message)
	}
	return s.startRun(ctx, actor, NewRunRequest{
		ProjectID: ref.ProjectID, StackID: ref.StackID, Kind: kind, Message: message, Branch: target, CommitSha: head.CommitSha,
	})
}

// ReportRun sets the run's commit status and, when a pull request plan ends, comments its summary. It never fails
// the caller: the run has already changed.
func (s *Service) ReportRun(ctx context.Context, run *models.Run) {
	rec := run.Record()
	if rec.Trigger == models.RunTriggerManual {
		return
	}
	if err := s.reportRun(ctx, rec); err != nil {
		s.logger.WarnContext(ctx, "iac: could not report the run to the repository", "runId", rec.ID, "error", err)
	}
}

func (s *Service) reportRun(ctx context.Context, rec models.RunRecord) error {
	connection, err := s.deps.Stores.VcsConnections.FindByProjectID(ctx, rec.ProjectID)
	if err != nil {
		return err
	}
	// The project may track another repository by now, where this run's commit and pull request mean nothing.
	if connection == nil || rec.Repository == nil || !connection.Tracks(*rec.Repository) {
		return nil
	}
	client, orgID, err := s.repositoryClient(ctx, connection)
	if err != nil {
		return err
	}
	targetURL := s.runURL(orgID, rec)
	status := commitStatuses[rec.Status]
	description := status.description
	if rec.ResourcesToAdd != nil && status.state != github.CommitStateFailure {
		description += ": " + planSummary(rec)
	}
	err = client.SetCommitStatus(ctx, connection.Repository(), rec.CommitSha, github.CommitStatus{
		State: status.state, Description: description, TargetURL: targetURL, Context: commitStatusContext(rec.StackID),
	})
	if err != nil {
		return err
	}
	isFinishedPullRequestPlan := rec.Kind == models.RunKindSpeculative && rec.PullRequestNumber != nil &&
		(rec.Status == models.RunStatusPlannedAndFinished || rec.Status == models.RunStatusErrored)
	if !isFinishedPullRequestPlan || !connection.PostsPlanComments() {
		return nil
	}
	link := ""
	if targetURL != "" {
		link = "\n\n[View the run](" + targetURL + ")"
	}
	stack, err := s.deps.Stores.Stacks.FindByID(ctx, store.StackRef{ProjectID: rec.ProjectID, StackID: rec.StackID})
	if err != nil {
		return err
	}
	// Several stacks can plan one pull request, so each comment names its stack.
	where := ""
	if stack != nil {
		where = " of stack `" + stack.Name() + "`"
	}
	where += " for `" + shortSha(rec.CommitSha) + "`"
	body := "**Infisical plan**" + where + ": " + planSummary(rec) + "." + link
	if rec.Status == models.RunStatusErrored {
		body = "**Infisical plan failed**" + where + "." + link
	}
	return client.CommentOnPullRequest(ctx, connection.Repository(), *rec.PullRequestNumber, body)
}

func shortSha(sha string) string {
	if len(sha) > 7 {
		return sha[:7]
	}
	return sha
}

// SkippedPlan is a pull request a stack would have planned had it changed a path the stack watches. It carries the
// connection the delivery was verified against: a replica may not hold it yet.
type SkippedPlan struct {
	Connection *models.VcsConnection
	StackID    string
	CommitSha  string
}

// reportSkippedPlans reports success for a stack that plans nothing, so a branch protection rule that requires its
// status does not wait forever.
func (s *Service) reportSkippedPlans(ctx context.Context, skipped []SkippedPlan) {
	for i := 0; i < len(skipped); {
		connection := skipped[i].Connection
		j := i
		for j < len(skipped) && skipped[j].Connection == connection {
			j++
		}
		if err := s.reportSkippedPlansOf(ctx, connection, skipped[i:j]); err != nil {
			s.logger.WarnContext(ctx, "iac: could not report skipped plans to the repository", "projectId", connection.ProjectID(), "error", err)
		}
		i = j
	}
}

func (s *Service) reportSkippedPlansOf(ctx context.Context, connection *models.VcsConnection, plans []SkippedPlan) error {
	client, orgID, err := s.repositoryClient(ctx, connection)
	if err != nil {
		return err
	}
	for _, plan := range plans {
		targetURL := ""
		if s.deps.SiteURL != "" {
			targetURL = fmt.Sprintf("%s/organizations/%s/projects/infra-management/%s/stacks/%s/overview", s.deps.SiteURL, orgID, connection.ProjectID(), plan.StackID)
		}
		err := client.SetCommitStatus(ctx, connection.Repository(), plan.CommitSha, github.CommitStatus{
			State: github.CommitStateSuccess, Description: "Skipped: no watched path changed", TargetURL: targetURL,
			Context: commitStatusContext(plan.StackID),
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// ResolveExecutorScope is the gateway an actor claims jobs as. A gateway's own token proves it is that gateway; an
// identity must still be allowed to run gateways, since its gateway stays assigned to projects after that is revoked.
func (s *Service) ResolveExecutorScope(ctx context.Context, actor *auth.Identity) (string, error) {
	if actor.Actor != auth.ActorTypeGateway {
		if err := s.deps.Executors.AssertCanRunGateways(ctx, actor); err != nil {
			return "", err
		}
	}
	gatewayID, err := s.deps.Executors.GatewayIDOf(ctx, actor)
	if err != nil {
		return "", err
	}
	if gatewayID == "" {
		return "", errutil.Forbidden("Only a gateway can claim infrastructure runs")
	}
	return gatewayID, nil
}

// ClaimJobFor claims the next job the gateway may run. Its pools are read for every attempt, so a gateway taken out
// of a pool during a long poll stops claiming that pool's jobs.
func (s *Service) ClaimJobFor(ctx context.Context, gatewayID string) (*ClaimedJob, error) {
	poolIDs, err := s.deps.Executors.PoolIDsForGateway(ctx, gatewayID)
	if err != nil {
		return nil, err
	}
	job, err := s.ClaimJob(ctx, store.ExecutorScope{GatewayID: gatewayID, GatewayPoolIDs: poolIDs})
	if err != nil || job == nil {
		return job, err
	}
	run, err := s.deps.Stores.Runs.FindByID(ctx, store.StackRef{ProjectID: job.Spec.ProjectID, StackID: job.Spec.StackID}, job.Spec.RunID)
	if err != nil || run == nil {
		return job, nil //nolint:nilerr // the job is claimed; reporting it is best effort
	}
	// Waiting lets the "running" status reach GitHub before the run's result can. A slow GitHub must not hold the answer
	// past the gateway's 60-second claim timeout, so the report goes on after the answer is sent.
	reported := make(chan struct{})
	go func() {
		defer close(reported)
		s.reportClaimedRun(context.WithoutCancel(ctx), run)
	}()
	select {
	case <-reported:
	case <-time.After(claimReportWait):
	}
	return job, nil
}

// reportClaimedRun reports the run again if it moved on while the first report was in flight: a slow "running"
// report can reach GitHub after the final one and leave the check pending.
func (s *Service) reportClaimedRun(ctx context.Context, run *models.Run) {
	s.ReportRun(ctx, run)
	latest, err := s.deps.Stores.Runs.FindByID(ctx, store.StackRef{ProjectID: run.ProjectID(), StackID: run.StackID()}, run.ID())
	if err != nil {
		s.logger.WarnContext(ctx, "iac: could not read the run again to report it", "runId", run.ID(), "error", err)
		return
	}
	if latest != nil && latest.Status() != run.Status() {
		s.ReportRun(ctx, latest)
	}
}

// JobSourceURL is a short-lived download URL of the commit the job runs.
func (s *Service) JobSourceURL(ctx context.Context, token string) (string, error) {
	source, err := s.JobSource(ctx, token)
	if err != nil {
		return "", err
	}
	connection, err := s.deps.Stores.VcsConnections.FindByProjectID(ctx, source.ProjectID)
	if err != nil {
		return "", err
	}
	if connection == nil {
		return "", errutil.BadRequest("This project's repository was disconnected after the run started.")
	}
	// The commit belongs to the repository connected when the run was queued, not to one connected since.
	if source.Repository == nil || !connection.Tracks(*source.Repository) {
		return "", errutil.BadRequest("This project's repository was changed after the run was queued.")
	}
	client, _, err := s.repositoryClient(ctx, connection)
	if err != nil {
		return "", err
	}
	return client.ArchiveURL(ctx, connection.Repository(), source.CommitSha)
}

// EndExpiredLeases ends the runs whose executor stopped reporting and tells their repositories.
func (s *Service) EndExpiredLeases(ctx context.Context) error {
	ended, err := s.ExpireLeases(ctx)
	if err != nil {
		return err
	}
	for _, run := range ended {
		s.ReportRun(ctx, run)
	}
	if len(ended) > 0 {
		s.logger.InfoContext(ctx, fmt.Sprintf("iac: ended %d run(s) whose executor stopped reporting", len(ended)))
	}
	return nil
}
