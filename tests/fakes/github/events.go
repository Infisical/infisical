package github

// SecretDetail identifies a secret within an account. Scope is the store address,
// such as repos/acme/app or orgs/acme.
type SecretDetail struct {
	Scope      string `json:"scope"`
	SecretName string `json:"secretName"`
}

type SecretCreated struct{ SecretDetail }
type SecretUpdated struct{ SecretDetail }
type SecretDeleted struct{ SecretDetail }

func (SecretCreated) EventName() string { return "github.secret-created" }
func (SecretUpdated) EventName() string { return "github.secret-updated" }
func (SecretDeleted) EventName() string { return "github.secret-deleted" }

type CommitStatusSet struct {
	Repo string `json:"repo"`
	CommitStatus
}

type CommentPosted struct {
	Repo string `json:"repo"`
	Comment
}

type CheckRunDetail struct {
	Repo string `json:"repo"`
	CheckRun
}

type CheckRunCreated struct{ CheckRunDetail }
type CheckRunUpdated struct{ CheckRunDetail }

// CheckRunCompleted is published when a check run gets its conclusion, whether it was created
// with one or updated to it.
type CheckRunCompleted struct{ CheckRunDetail }

func (CheckRunCreated) EventName() string   { return "github.check-run-created" }
func (CheckRunUpdated) EventName() string   { return "github.check-run-updated" }
func (CheckRunCompleted) EventName() string { return "github.check-run-completed" }

func (CommitStatusSet) EventName() string { return "github.commit-status-set" }
func (CommentPosted) EventName() string   { return "github.comment-posted" }
