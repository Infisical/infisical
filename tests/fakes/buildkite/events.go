package buildkite

// SecretDetail identifies a secret within an account.
type SecretDetail struct {
	OrgSlug   string `json:"orgSlug"`
	ClusterID string `json:"clusterId"`
	SecretID  string `json:"secretId"`
	Key       string `json:"key"`
}

type SecretCreated struct{ SecretDetail }
type SecretValueUpdated struct{ SecretDetail }
type SecretDeleted struct{ SecretDetail }

func (SecretCreated) EventName() string      { return "buildkite.secret-created" }
func (SecretValueUpdated) EventName() string { return "buildkite.secret-value-updated" }
func (SecretDeleted) EventName() string      { return "buildkite.secret-deleted" }
