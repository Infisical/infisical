package service

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/github"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/errutil"
)

// VerifyWebhookSignature checks the signature over the raw body against the GitHub App's webhook secret. Without a
// configured secret nothing can be verified, so every delivery is refused.
func (s *Service) VerifyWebhookSignature(ctx context.Context, signature string, body []byte) error {
	secret, err := s.deps.GitHub.WebhookSecret(ctx)
	if err != nil {
		return err
	}
	refusal := errutil.Unauthorized("Invalid webhook signature")
	if secret == "" || signature == "" {
		return refusal
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	expected := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(expected), []byte(signature)) {
		return refusal
	}
	return nil
}

// ReceiveWebhook starts the run an event calls for in every stack that watches the change, in every project tracking
// the repository through the installation the event came from, and reports them. event is nil for a delivery that
// starts nothing. The signature must have been verified.
func (s *Service) ReceiveWebhook(ctx context.Context, event *models.VcsEvent) ([]*models.Run, error) {
	if event == nil {
		return []*models.Run{}, nil
	}
	var connections []*models.VcsConnection
	// A delivery is never sent again, so a connection saved a moment ago must not be missed on a replica.
	err := s.primary(ctx, func(st store.Stores) error {
		var err error
		connections, err = st.VcsConnections.FindByRepository(ctx, event.Repository)
		return err
	})
	if err != nil {
		return nil, err
	}
	started := []*models.Run{}
	var superseded []*models.Run
	var skipped []SkippedPlan
	var failures []error
	for _, connection := range connections {
		outcome, err := s.startRunsOf(ctx, connection, event)
		started = append(started, outcome.started...)
		superseded = append(superseded, outcome.superseded...)
		skipped = append(skipped, outcome.skipped...)
		failures = append(failures, outcome.failures...)
		if err != nil {
			failures = append(failures, err)
		}
	}
	for _, run := range append(append([]*models.Run{}, started...), superseded...) {
		s.ReportRun(ctx, run)
	}
	s.reportSkippedPlans(ctx, skipped)
	if len(failures) > 0 {
		return nil, failures[0]
	}
	return started, nil
}

type webhookOutcome struct {
	started    []*models.Run
	superseded []*models.Run
	skipped    []SkippedPlan
	// failures are the stacks that failed; one must not keep the event from the others that watch the change.
	failures []error
}

// usesInstallation asks at delivery whether the connection stands for the installation: a reinstalled app has a new
// one. A replica can still hold the installation from before a reauthorization, and a refused delivery is never sent
// again, so the primary has the last word.
func (s *Service) usesInstallation(ctx context.Context, connection *models.VcsConnection, installationID string) (bool, error) {
	for _, fromPrimary := range []bool{false, true} {
		current, err := s.deps.GitHub.InstallationID(ctx, connection.AppConnectionID(), fromPrimary)
		if err != nil {
			return false, err
		}
		if current != "" && current == installationID {
			return true, nil
		}
	}
	return false, nil
}

// projectEvent answers what every stack of one project asks the provider about the event, once.
type projectEvent struct {
	s          *Service
	connection *models.VcsConnection
	event      *models.VcsEvent
	client     RepositoryClient

	changedPaths       []string
	hasChangedPaths    bool
	branchHead         *github.BranchHead
	pullRequestHead    string
	hasPullRequestHead bool
}

func (p *projectEvent) repositoryClient(ctx context.Context) (RepositoryClient, error) {
	if p.client == nil {
		client, _, err := p.s.repositoryClient(ctx, p.connection)
		if err != nil {
			return nil, err
		}
		p.client = client
	}
	return p.client, nil
}

func (p *projectEvent) ChangedPaths(ctx context.Context) ([]string, error) {
	if p.hasChangedPaths {
		return p.changedPaths, nil
	}
	if p.event.Kind == models.VcsEventPush {
		p.changedPaths, p.hasChangedPaths = p.event.ChangedPaths, true
		return p.changedPaths, nil
	}
	client, err := p.repositoryClient(ctx)
	if err != nil {
		return nil, err
	}
	paths, err := client.PullRequestChangedPaths(ctx, p.connection.Repository(), p.event.Number)
	if err != nil {
		return nil, err
	}
	p.changedPaths, p.hasChangedPaths = paths, true
	return paths, nil
}

func (p *projectEvent) BranchHead(ctx context.Context, branch string) (commitSha, message string, err error) {
	if p.branchHead == nil {
		client, err := p.repositoryClient(ctx)
		if err != nil {
			return "", "", err
		}
		head, err := client.BranchHead(ctx, p.connection.Repository(), branch)
		if err != nil {
			return "", "", err
		}
		p.branchHead = head
	}
	return p.branchHead.CommitSha, p.branchHead.Message, nil
}

func (p *projectEvent) PullRequestHead(ctx context.Context) (string, error) {
	if !p.hasPullRequestHead {
		client, err := p.repositoryClient(ctx)
		if err != nil {
			return "", err
		}
		head, err := client.PullRequestHead(ctx, p.connection.Repository(), p.event.Number)
		if err != nil {
			return "", err
		}
		p.pullRequestHead, p.hasPullRequestHead = head, true
	}
	return p.pullRequestHead, nil
}

func (s *Service) startRunsOf(ctx context.Context, connection *models.VcsConnection, event *models.VcsEvent) (webhookOutcome, error) {
	var outcome webhookOutcome
	uses, err := s.usesInstallation(ctx, connection, event.InstallationID)
	if err != nil || !uses {
		return outcome, err
	}
	var stacks []*models.Stack
	err = s.primary(ctx, func(st store.Stores) error {
		var err error
		stacks, err = st.Stacks.ListByProjectID(ctx, connection.ProjectID())
		return err
	})
	if err != nil {
		return outcome, err
	}
	project := &projectEvent{s: s, connection: connection, event: event}
	for _, stack := range stacks {
		queued, skip, err := s.startRunFor(ctx, project, stack)
		if err != nil {
			outcome.failures = append(outcome.failures, err)
			continue
		}
		if skip != nil {
			outcome.skipped = append(outcome.skipped, *skip)
		}
		if queued != nil {
			if queued.Run != nil {
				outcome.started = append(outcome.started, queued.Run)
			}
			outcome.superseded = append(outcome.superseded, queued.Superseded...)
		}
	}
	return outcome, nil
}

func (s *Service) startRunFor(ctx context.Context, project *projectEvent, stack *models.Stack) (*QueuedRuns, *SkippedPlan, error) {
	event, connection := project.event, project.connection
	branch := stack.TrackedBranch(connection.Branch())
	if event.Kind == models.VcsEventPush {
		if event.Branch != branch {
			return nil, nil, nil
		}
		paths, err := project.ChangedPaths(ctx)
		if err != nil {
			return nil, nil, err
		}
		if !stack.Watches(paths) {
			return nil, nil, nil
		}
		// Deliveries can arrive out of order or twice. Applying an older commit after a newer one would roll the
		// infrastructure back, so the run is for the branch's current head, which contains the pushed change.
		headSha, headMessage, err := project.BranchHead(ctx, event.Branch)
		if err != nil {
			return nil, nil, err
		}
		message := headMessage
		if headSha == event.CommitSha {
			message = event.Message
		}
		queued, err := s.QueueRun(ctx, NewRunRequest{
			ProjectID: stack.ProjectID(), StackID: stack.ID(), Kind: models.RunKindPlanAndApply, Trigger: models.RunTriggerVcsPush,
			Message: firstLine(message), Branch: event.Branch, CommitSha: headSha,
		})
		return queued, nil, err
	}
	if !connection.PlansPullRequest(event.IsFromFork) || event.BaseBranch != branch {
		return nil, nil, nil
	}
	// A stack that watches every path plans without the provider being asked what the pull request changes.
	isWatched := stack.WatchesEverything()
	if !isWatched {
		paths, err := project.ChangedPaths(ctx)
		if err != nil {
			return nil, nil, err
		}
		isWatched = stack.Watches(paths)
	}
	// A late event for an older commit would cancel the plan of the head and plan a commit nobody can merge any more.
	head, err := project.PullRequestHead(ctx)
	if err != nil {
		return nil, nil, err
	}
	if head != event.HeadSha {
		return nil, nil, nil
	}
	if !isWatched {
		return nil, &SkippedPlan{Connection: connection, StackID: stack.ID(), CommitSha: event.HeadSha}, nil
	}
	number := event.Number
	queued, err := s.QueueRun(ctx, NewRunRequest{
		ProjectID: stack.ProjectID(), StackID: stack.ID(), Kind: models.RunKindSpeculative, Trigger: models.RunTriggerPullRequest,
		Message: truncateUTF16(event.Title, maxRunMessageLength), Branch: event.HeadBranch, CommitSha: event.HeadSha,
		PullRequestNumber: &number,
	})
	return queued, nil, err
}
