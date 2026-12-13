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

// HookCreated and HookDeleted name the repository a webhook was registered on or removed from.
type HookCreated struct {
	Repo string `json:"repo"`
	Hook Hook   `json:"hook"`
}

type HookDeleted struct {
	Repo string `json:"repo"`
	ID   int64  `json:"id"`
}

type CommitStatusSet struct {
	Repo string `json:"repo"`
	CommitStatus
}

type CommentPosted struct {
	Repo string `json:"repo"`
	Comment
}

func (HookCreated) EventName() string     { return "github.hook-created" }
func (HookDeleted) EventName() string     { return "github.hook-deleted" }
func (CommitStatusSet) EventName() string { return "github.commit-status-set" }
func (CommentPosted) EventName() string   { return "github.comment-posted" }
