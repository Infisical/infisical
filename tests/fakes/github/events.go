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

func (CommitStatusSet) EventName() string { return "github.commit-status-set" }
func (CommentPosted) EventName() string   { return "github.comment-posted" }

type InstallationTokenIssued struct{ InstallationToken }
type InstallationTokenRevoked struct{ InstallationToken }

func (InstallationTokenIssued) EventName() string  { return "github.installation-token-issued" }
func (InstallationTokenRevoked) EventName() string { return "github.installation-token-revoked" }
