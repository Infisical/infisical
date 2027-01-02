package models

import (
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"github.com/google/uuid"
)

// VcsProvider hosts the repository a project is connected to.
type VcsProvider string

const VcsProviderGitHub VcsProvider = "github"

func (p VcsProvider) webURL() string {
	switch p {
	case VcsProviderGitHub:
		return "https://github.com"
	default:
		return ""
	}
}

var repositoryPattern = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)

// SourceLinks are the provider's web pages for a run's commit, branch and pull request.
type SourceLinks struct {
	Commit      *string
	Branch      *string
	PullRequest *string
}

// VcsSourceLinks builds the links for a run's source; nil when the run has no repository.
func VcsSourceLinks(provider *VcsProvider, repository *string, branch, commitSha string, pullRequestNumber *int) *SourceLinks {
	if provider == nil || repository == nil || *repository == "" {
		return nil
	}
	base := fmt.Sprintf("%s/%s", provider.webURL(), *repository)
	links := &SourceLinks{}
	if commitSha != "" {
		s := fmt.Sprintf("%s/commit/%s", base, commitSha)
		links.Commit = &s
	}
	if branch != "" {
		segments := strings.Split(branch, "/")
		for i, seg := range segments {
			segments[i] = encodeURIComponent(seg)
		}
		s := fmt.Sprintf("%s/tree/%s", base, strings.Join(segments, "/"))
		links.Branch = &s
	}
	if pullRequestNumber != nil && *pullRequestNumber != 0 {
		s := fmt.Sprintf("%s/pull/%d", base, *pullRequestNumber)
		links.PullRequest = &s
	}
	return links
}

// encodeURIComponent matches JavaScript's: everything but A-Z a-z 0-9 - _ . ! ~ * ' ( ) is escaped.
func encodeURIComponent(s string) string {
	escaped := url.QueryEscape(s)
	escaped = strings.ReplaceAll(escaped, "+", "%20")
	for _, c := range []string{"!", "'", "(", ")", "*"} {
		escaped = strings.ReplaceAll(escaped, url.QueryEscape(c), c)
	}
	return escaped
}

// VcsSettings is what a user chooses when connecting a repository.
type VcsSettings struct {
	AppConnectionID         string
	Repository              string
	Branch                  string
	SpeculativePlansEnabled bool
	PostPlanComments        bool
}

// VcsConnectionRecord is a project's repository connection as stored.
type VcsConnectionRecord struct {
	ID        string
	ProjectID string
	Provider  VcsProvider
	VcsSettings
}

// VcsConnection links a project to the repository whose pushes and pull requests start its stacks' runs.
type VcsConnection struct {
	rec VcsConnectionRecord
}

// NewVcsConnection validates settings and returns a GitHub connection that has not been stored yet.
func NewVcsConnection(projectID string, settings VcsSettings) (*VcsConnection, error) {
	valid, err := validateVcsSettings(settings)
	if err != nil {
		return nil, err
	}
	return &VcsConnection{rec: VcsConnectionRecord{
		ID: uuid.NewString(), ProjectID: projectID, Provider: VcsProviderGitHub, VcsSettings: valid,
	}}, nil
}

// RestoreVcsConnection rebuilds a connection from stored data. Only stores call it.
func RestoreVcsConnection(rec VcsConnectionRecord) *VcsConnection { return &VcsConnection{rec: rec} }

// Record returns the connection as stores and handlers read it.
func (c *VcsConnection) Record() VcsConnectionRecord { return c.rec }

func (c *VcsConnection) ID() string              { return c.rec.ID }
func (c *VcsConnection) ProjectID() string       { return c.rec.ProjectID }
func (c *VcsConnection) AppConnectionID() string { return c.rec.AppConnectionID }
func (c *VcsConnection) Provider() VcsProvider   { return c.rec.Provider }
func (c *VcsConnection) Repository() string      { return c.rec.Repository }
func (c *VcsConnection) Branch() string          { return c.rec.Branch }
func (c *VcsConnection) PostsPlanComments() bool { return c.rec.PostPlanComments }

// Tracks reports whether repository is the connected one. GitHub compares repository names without case.
func (c *VcsConnection) Tracks(repository string) bool {
	return strings.EqualFold(c.rec.Repository, repository)
}

// PlansPullRequest reports whether a pull request gets a speculative plan. One from a fork runs code its author
// controls with this project's variables, so it never plans.
func (c *VcsConnection) PlansPullRequest(isFromFork bool) bool {
	return c.rec.SpeculativePlansEnabled && !isFromFork
}

// Update replaces the connection's settings.
func (c *VcsConnection) Update(settings VcsSettings) error {
	valid, err := validateVcsSettings(settings)
	if err != nil {
		return err
	}
	c.rec.VcsSettings = valid
	return nil
}

func validateVcsSettings(s VcsSettings) (VcsSettings, error) {
	s.Repository = strings.TrimSpace(s.Repository)
	if !repositoryPattern.MatchString(s.Repository) {
		return VcsSettings{}, ruleViolation("'%s' is not a repository name like owner/name", s.Repository)
	}
	s.Branch = strings.TrimSpace(s.Branch)
	if s.Branch == "" {
		return VcsSettings{}, ruleViolation("A branch to track is required")
	}
	return s, nil
}

// VcsPush is a push to a connected repository.
type VcsPush struct {
	InstallationID string
	Repository     string
	Branch         string
	CommitSha      string
	Message        string
	// Nil when the provider could not list them.
	ChangedPaths []string
}

// VcsPullRequest is a pull request opened or updated against a connected repository.
type VcsPullRequest struct {
	InstallationID string
	Repository     string
	Number         int
	Title          string
	BaseBranch     string
	HeadBranch     string
	HeadSha        string
	IsFromFork     bool
}
