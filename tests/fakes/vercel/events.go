package vercel

// EnvDetail identifies an environment variable record within an account.
type EnvDetail struct {
	ProjectID string `json:"projectId"`
	EnvID     string `json:"envId"`
	Key       string `json:"key"`
}

type EnvCreated struct{ EnvDetail }
type EnvUpdated struct{ EnvDetail }
type EnvDeleted struct{ EnvDetail }

func (EnvCreated) EventName() string { return "vercel.env-created" }
func (EnvUpdated) EventName() string { return "vercel.env-updated" }
func (EnvDeleted) EventName() string { return "vercel.env-deleted" }

// SharedEnvDetail identifies a team shared environment variable within an account.
type SharedEnvDetail struct {
	EnvID string `json:"envId"`
	Key   string `json:"key"`
}

type SharedEnvCreated struct{ SharedEnvDetail }
type SharedEnvUpdated struct{ SharedEnvDetail }
type SharedEnvDeleted struct{ SharedEnvDetail }

func (SharedEnvCreated) EventName() string { return "vercel.shared-env-created" }
func (SharedEnvUpdated) EventName() string { return "vercel.shared-env-updated" }
func (SharedEnvDeleted) EventName() string { return "vercel.shared-env-deleted" }
