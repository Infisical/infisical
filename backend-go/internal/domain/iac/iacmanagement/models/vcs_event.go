package models

// VcsEventKind is the kind of repository event that can start runs.
type VcsEventKind string

const (
	VcsEventPush        VcsEventKind = "push"
	VcsEventPullRequest VcsEventKind = "pull-request"
)

// VcsEvent is a push to a branch or a pull request opened, updated or reopened, as the provider delivered it.
type VcsEvent struct {
	Kind           VcsEventKind
	InstallationID string
	Repository     string

	// A push. ChangedPaths is nil when the provider did not list every commit, which any watched path matches.
	Branch       string
	CommitSha    string
	Message      string
	ChangedPaths []string

	// A pull request.
	Number     int
	Title      string
	BaseBranch string
	HeadBranch string
	HeadSha    string
	IsFromFork bool
}
