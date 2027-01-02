package models

import (
	"encoding/json"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

const (
	branchRefPrefix = "refs/heads/"
	// GitHub lists at most this many commits in a push. Past it the changed paths are incomplete.
	gitHubPushCommitLimit = 20
)

var (
	gitHubCommitSha           = regexp.MustCompile(`^[0-9a-f]{40,64}$`)
	plannedPullRequestActions = []string{"opened", "synchronize", "reopened"}
	gitHubEventsThatStartRuns = []string{"push", "pull_request"}
)

// IsGitHubEventThatStartsRuns tells whether a delivery of this X-GitHub-Event can start runs at all.
func IsGitHubEventThatStartsRuns(eventName string) bool {
	return slices.Contains(gitHubEventsThatStartRuns, eventName)
}

type gitHubRepository struct {
	FullName *string `json:"full_name"`
}

type gitHubInstallation struct {
	ID json.RawMessage `json:"id"`
}

type gitHubPush struct {
	Ref          *string             `json:"ref"`
	After        *string             `json:"after"`
	Deleted      *bool               `json:"deleted"`
	Repository   *gitHubRepository   `json:"repository"`
	Installation *gitHubInstallation `json:"installation"`
	HeadCommit   *struct {
		Message *string `json:"message"`
	} `json:"head_commit"`
	Commits *[]struct {
		Added    []string `json:"added"`
		Modified []string `json:"modified"`
		Removed  []string `json:"removed"`
	} `json:"commits"`
}

type gitHubPullRequest struct {
	Action       *string             `json:"action"`
	Number       *json.Number        `json:"number"`
	Repository   *gitHubRepository   `json:"repository"`
	Installation *gitHubInstallation `json:"installation"`
	PullRequest  *struct {
		Title *string `json:"title"`
		Base  *struct {
			Ref  *string           `json:"ref"`
			Repo *gitHubRepository `json:"repo"`
		} `json:"base"`
		Head *struct {
			Ref  *string           `json:"ref"`
			Sha  *string           `json:"sha"`
			Repo *gitHubRepository `json:"repo"`
		} `json:"head"`
	} `json:"pull_request"`
}

func (r *gitHubRepository) valid() bool { return r != nil && r.FullName != nil }

// installationID is the id GitHub sends as a number, or as a non-empty string.
func (i *gitHubInstallation) installationID() (string, bool) {
	if i == nil || len(i.ID) == 0 {
		return "", false
	}
	var text string
	if err := json.Unmarshal(i.ID, &text); err == nil {
		return text, text != ""
	}
	var number json.Number
	if err := json.Unmarshal(i.ID, &number); err != nil {
		return "", false
	}
	return integerText(number)
}

func integerText(number json.Number) (string, bool) {
	value, err := strconv.ParseFloat(string(number), 64)
	if err != nil || value != float64(int64(value)) {
		return "", false
	}
	return strconv.FormatInt(int64(value), 10), true
}

// ParseGitHubEvent reads a GitHub delivery. It returns nil for an event that starts nothing: another event type, a
// tag, a deleted branch, a pull request action that changes no code, an unreadable body, or an event that names no
// app installation.
func ParseGitHubEvent(eventName string, body []byte) *VcsEvent {
	switch eventName {
	case "push":
		return parseGitHubPush(body)
	case "pull_request":
		return parseGitHubPullRequest(body)
	default:
		return nil
	}
}

func parseGitHubPush(body []byte) *VcsEvent {
	var push gitHubPush
	if err := json.Unmarshal(body, &push); err != nil {
		return nil
	}
	installationID, ok := push.Installation.installationID()
	if !ok || push.Ref == nil || push.After == nil || !gitHubCommitSha.MatchString(*push.After) || !push.Repository.valid() {
		return nil
	}
	if (push.Deleted != nil && *push.Deleted) || !strings.HasPrefix(*push.Ref, branchRefPrefix) {
		return nil
	}
	event := &VcsEvent{
		Kind:           VcsEventPush,
		InstallationID: installationID,
		Repository:     *push.Repository.FullName,
		Branch:         strings.TrimPrefix(*push.Ref, branchRefPrefix),
		CommitSha:      *push.After,
	}
	if push.HeadCommit != nil && push.HeadCommit.Message != nil {
		event.Message = *push.HeadCommit.Message
	}
	if push.Commits != nil && len(*push.Commits) < gitHubPushCommitLimit {
		event.ChangedPaths = []string{}
		for _, commit := range *push.Commits {
			event.ChangedPaths = append(event.ChangedPaths, commit.Added...)
			event.ChangedPaths = append(event.ChangedPaths, commit.Modified...)
			event.ChangedPaths = append(event.ChangedPaths, commit.Removed...)
		}
	}
	return event
}

func parseGitHubPullRequest(body []byte) *VcsEvent {
	var pr gitHubPullRequest
	if err := json.Unmarshal(body, &pr); err != nil {
		return nil
	}
	installationID, ok := pr.Installation.installationID()
	if !ok || pr.Action == nil || pr.Number == nil || !pr.Repository.valid() || pr.PullRequest == nil {
		return nil
	}
	number, ok := integerText(*pr.Number)
	if !ok {
		return nil
	}
	request := pr.PullRequest
	if request.Title == nil || request.Base == nil || request.Base.Ref == nil || !request.Base.Repo.valid() ||
		request.Head == nil || request.Head.Ref == nil || request.Head.Sha == nil || !gitHubCommitSha.MatchString(*request.Head.Sha) {
		return nil
	}
	if request.Head.Repo != nil && request.Head.Repo.FullName == nil {
		return nil
	}
	if !slices.Contains(plannedPullRequestActions, *pr.Action) {
		return nil
	}
	parsedNumber, err := strconv.Atoi(number)
	if err != nil {
		return nil
	}
	// A deleted head repository is treated as a fork: its code cannot be vouched for.
	isFromFork := request.Head.Repo == nil ||
		!strings.EqualFold(*request.Head.Repo.FullName, *request.Base.Repo.FullName)
	return &VcsEvent{
		Kind:           VcsEventPullRequest,
		InstallationID: installationID,
		Repository:     *pr.Repository.FullName,
		Number:         parsedNumber,
		Title:          *request.Title,
		BaseBranch:     *request.Base.Ref,
		HeadBranch:     *request.Head.Ref,
		HeadSha:        *request.Head.Sha,
		IsFromFork:     isFromFork,
	}
}
