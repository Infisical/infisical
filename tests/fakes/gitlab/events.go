package gitlab

// HookDetail identifies a webhook within an account.
type HookDetail struct {
	Project string `json:"project"`
	HookID  int    `json:"hookId"`
	URL     string `json:"url"`
}

type HookCreated struct{ HookDetail }
type HookUpdated struct{ HookDetail }
type HookRemoved struct{ HookDetail }

func (HookCreated) EventName() string { return "gitlab.hook-created" }
func (HookUpdated) EventName() string { return "gitlab.hook-updated" }
func (HookRemoved) EventName() string { return "gitlab.hook-removed" }
