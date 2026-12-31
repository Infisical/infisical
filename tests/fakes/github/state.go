// Package github fakes the parts of GitHub's API that Infisical calls.
//
// One fake for the service, not one per feature. App connections, secret sync,
// rotation and scanning all talk to the same GitHub with the same credential, so
// splitting them would mean two things claiming to be GitHub and free to disagree.
package github

import (
	"net/http"
	"sync"
	"time"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// Account is one GitHub account, addressed by the token a test invented.
type Account struct {
	Login  string            `json:"login"`
	Stores map[string]*Store `json:"stores"`
	// Repositories by full name, such as acme/infra.
	Repos map[string]*Repo `json:"repos,omitempty"`

	// The user's profile and emails, read by GitHub login.
	ID     int64   `json:"id,omitempty"`
	Name   string  `json:"name,omitempty"`
	Emails []Email `json:"emails,omitempty"`

	// Installed is whether the IaC GitHub App is installed on the account. The installation's id is
	// InstallationID of the account's credential.
	Installed bool `json:"installed,omitempty"`
	// RadarInstalled is the same for the Radar GitHub App, whose installation has its own id,
	// RadarInstallationID.
	RadarInstalled bool `json:"radarInstalled,omitempty"`
	// Repositories by full name that the installation covers and the user who connects it cannot access.
	HiddenFromUser map[string]bool `json:"hiddenFromUser,omitempty"`

	mu     sync.Mutex
	mux    *http.ServeMux
	events fakenet.Emitter
}

// Dependabot and Codespaces name the secret types GitHub stores apart from Actions
// secrets, at the same organizations and repositories.
const (
	Dependabot = "dependabot"
	Codespaces = "codespaces"
)

var secretTypes = []string{Dependabot, Codespaces}

// Store is a bag of secrets.
//
// GitHubSyncScope has three values and the secret types differ only in the path they
// address, so one type covers all of them:
//
//	orgs/acme                    organization Actions secrets
//	repos/acme/app               repository Actions secrets
//	repos/acme/app/envs/prod     repository environment Actions secrets
//	orgs/acme/dependabot         organization Dependabot secrets
//	repos/acme/app/codespaces    repository Codespaces secrets
type Store struct {
	KeyID   string            `json:"keyId"`
	Secrets map[string]Secret `json:"secrets"`

	// Unexported so the admin API never carries the private half. GitHub issues a
	// public key per scope and takes a sealed box, and holding the other half is
	// what lets a test assert on the plaintext that was actually delivered.
	pub  *[32]byte
	priv *[32]byte
}

type Secret struct {
	Value string `json:"value"`
	// Organization secrets only: which of the organization's repositories can read it.
	Visibility            string    `json:"visibility,omitempty"`
	SelectedRepositoryIDs []int     `json:"selectedRepositoryIds,omitempty"`
	UpdatedAt             time.Time `json:"updatedAt"`
}

// Email is one address on the account, as GET /user/emails lists it.
type Email struct {
	Email      string  `json:"email"`
	Primary    bool    `json:"primary"`
	Verified   bool    `json:"verified"`
	Visibility *string `json:"visibility"`
}

// Repo is what Infisical reads from and writes to a repository beyond its secrets.
type Repo struct {
	// Branch name to the commit at its head.
	Branches map[string]Commit `json:"branches,omitempty"`
	// The files every commit's archive holds, by path.
	Files map[string]string `json:"files,omitempty"`
	// Pull request number to the commit at its head.
	PullRequests map[string]Commit `json:"pullRequests,omitempty"`
	// Commit sha to its parents and changes, for reading one commit or comparing two.
	Commits   map[string]CommitDetail `json:"commits,omitempty"`
	Statuses  []CommitStatus          `json:"statuses,omitempty"`
	CheckRuns []CheckRun              `json:"checkRuns,omitempty"`
	Comments  []Comment               `json:"comments,omitempty"`
}

type Commit struct {
	SHA     string `json:"sha"`
	Message string `json:"message,omitempty"`
}

// CommitDetail is a commit as GET /repos/{owner}/{repo}/commits/{ref} describes it.
type CommitDetail struct {
	Commit
	Parents []string     `json:"parents,omitempty"`
	Author  CommitAuthor `json:"author"`
	Files   []CommitFile `json:"files,omitempty"`
}

type CommitAuthor struct {
	Name  string    `json:"name"`
	Email string    `json:"email"`
	Date  time.Time `json:"date"`
}

// CommitFile is one file a commit changed. Patch is its unified diff from the first hunk on.
type CommitFile struct {
	Filename string `json:"filename"`
	Status   string `json:"status"`
	Patch    string `json:"patch"`
}

// CheckRun is one run of an app's check on a commit.
type CheckRun struct {
	ID          int64             `json:"id"`
	AppID       string            `json:"appId"`
	Name        string            `json:"name"`
	HeadSHA     string            `json:"headSha"`
	ExternalID  string            `json:"externalId,omitempty"`
	DetailsURL  string            `json:"detailsUrl,omitempty"`
	Status      string            `json:"status"`
	Conclusion  string            `json:"conclusion,omitempty"`
	Title       string            `json:"title,omitempty"`
	Summary     string            `json:"summary,omitempty"`
	Text        string            `json:"text,omitempty"`
	Annotations []CheckAnnotation `json:"annotations,omitempty"`
	// The buttons GitHub shows on the check.
	Actions []CheckAction `json:"actions,omitempty"`
	// Every body the app sent for the run, since a later update replaces what an earlier one showed.
	Writes []string `json:"writes"`
}

// CheckAnnotation is a note a check leaves on lines of a file.
type CheckAnnotation struct {
	Path            string `json:"path"`
	StartLine       int    `json:"start_line"`
	EndLine         int    `json:"end_line"`
	AnnotationLevel string `json:"annotation_level"`
	Title           string `json:"title,omitempty"`
	Message         string `json:"message"`
	RawDetails      string `json:"raw_details,omitempty"`
}

// CheckAction is a button on a check. GitHub sends its identifier to the app when someone presses it.
type CheckAction struct {
	Label       string `json:"label"`
	Description string `json:"description"`
	Identifier  string `json:"identifier"`
}

type CommitStatus struct {
	SHA         string `json:"sha"`
	State       string `json:"state"`
	Description string `json:"description"`
	Context     string `json:"context"`
	TargetURL   string `json:"targetUrl,omitempty"`
}

// Comment is a comment on an issue or pull request.
type Comment struct {
	Number int    `json:"number"`
	Body   string `json:"body"`
}
