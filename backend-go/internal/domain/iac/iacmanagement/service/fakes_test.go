package service_test

import (
	"context"
	"strings"
	"sync"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/github"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type reportedStatus struct {
	Repository string
	CommitSha  string
	Status     github.CommitStatus
}

type reportedComment struct {
	Repository string
	Number     int
	Body       string
}

// fakeGitHub stands in for one GitHub installation: branches, pull requests and what was reported to them.
type fakeGitHub struct {
	mu             sync.Mutex
	installationID string
	secret         string
	removed        bool
	branches       map[string]github.BranchHead
	pullHeads      map[int]string
	pullPaths      map[int][]string
	statuses       []reportedStatus
	comments       []reportedComment
	failReports    bool
}

func newFakeGitHub() *fakeGitHub {
	return &fakeGitHub{
		installationID: "42",
		secret:         "webhook-secret",
		branches:       map[string]github.BranchHead{},
		pullHeads:      map[int]string{},
		pullPaths:      map[int][]string{},
	}
}

func (g *fakeGitHub) Client(context.Context, string) (service.RepositoryClient, string, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.removed {
		return nil, "", nil
	}
	return g, orgID.String(), nil
}

func (g *fakeGitHub) InstallationID(context.Context, string, bool) (string, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.removed {
		return "", nil
	}
	return g.installationID, nil
}

func (g *fakeGitHub) WebhookSecret(context.Context) (string, error) { return g.secret, nil }

func (g *fakeGitHub) BranchHead(_ context.Context, _, branch string) (*github.BranchHead, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	head, ok := g.branches[branch]
	if !ok {
		return nil, errutil.BadRequest("GitHub could not find what was needed to read the branch.")
	}
	return &head, nil
}

func (g *fakeGitHub) PullRequestHead(_ context.Context, _ string, number int) (string, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.pullHeads[number], nil
}

func (g *fakeGitHub) PullRequestChangedPaths(_ context.Context, _ string, number int) ([]string, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.pullPaths[number], nil
}

func (g *fakeGitHub) ArchiveURL(_ context.Context, repository, commitSha string) (string, error) {
	return "https://codeload.github.com/" + strings.ToLower(repository) + "/legacy.tar.gz/" + commitSha, nil
}

func (g *fakeGitHub) SetCommitStatus(_ context.Context, repository, commitSha string, status github.CommitStatus) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.failReports {
		return errutil.BadRequest("Could not set the commit status on GitHub.")
	}
	g.statuses = append(g.statuses, reportedStatus{Repository: repository, CommitSha: commitSha, Status: status})
	return nil
}

func (g *fakeGitHub) CommentOnPullRequest(_ context.Context, repository string, number int, body string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.comments = append(g.comments, reportedComment{Repository: repository, Number: number, Body: body})
	return nil
}

func (g *fakeGitHub) reportedStatuses() []reportedStatus {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]reportedStatus(nil), g.statuses...)
}

// fakeGateways is one gateway, in the pools listed, that identities may run unless refused.
type fakeGateways struct {
	gatewayID string
	poolIDs   []string
	refuse    bool
}

func (f *fakeGateways) AssertCanRunGateways(context.Context, *auth.Identity) error {
	if f.refuse {
		return errutil.Forbidden("You are not allowed to create-gateways on gateway")
	}
	return nil
}

func (f *fakeGateways) GatewayIDOf(context.Context, *auth.Identity) (string, error) { return f.gatewayID, nil }

func (f *fakeGateways) PoolIDsForGateway(context.Context, string) ([]string, error) { return f.poolIDs, nil }
