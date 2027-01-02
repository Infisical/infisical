package handler

import (
	"fmt"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/validate"
)

// MaxNamedActors is AGENT_VAULT_MAX_GRANTEES: how many users, identities and groups one request may name.
const MaxNamedActors = 100

// ActorIDs is memberIdsShape: user, machine identity and group ids, each list defaulting to empty.
type ActorIDs struct {
	UserIDs            *[]string `json:"userIds"`
	MachineIdentityIDs *[]string `json:"machineIdentityIds"`
	GroupIDs           *[]string `json:"groupIds"`
}

func orEmpty(ids *[]string) []string {
	if ids == nil {
		return []string{}
	}
	return *ids
}

func (a ActorIDs) Users() []string      { return orEmpty(a.UserIDs) }
func (a ActorIDs) Identities() []string { return orEmpty(a.MachineIdentityIDs) }
func (a ActorIDs) Groups() []string     { return orEmpty(a.GroupIDs) }

// Check reports every id that is not a UUID.
func (a ActorIDs) Check() []errutil.Issue {
	var issues []errutil.Issue
	for _, field := range []struct {
		name string
		ids  []string
	}{{"userIds", a.Users()}, {"machineIdentityIds", a.Identities()}, {"groupIds", a.Groups()}} {
		for i, id := range field.ids {
			if !validate.IsUUID(id) {
				issues = append(issues, errutil.InvalidString("uuid", field.name, i))
			}
		}
	}
	return issues
}

// Count is how many actors the ids name.
func (a ActorIDs) Count() int { return len(a.Users()) + len(a.Identities()) + len(a.Groups()) }

// CheckNamedCount is the refine pair every actor list ends with: at least one actor, at most MaxNamedActors.
// action completes "<action> at most 100 users, machine identities, and groups at a time".
func CheckNamedCount(count int, action string) []errutil.Issue {
	var issues []errutil.Issue
	if count == 0 {
		issues = append(issues, errutil.Custom("Name at least one user, machine identity, or group"))
	}
	if count > MaxNamedActors {
		issues = append(issues, errutil.Custom(fmt.Sprintf("%s at most %d users, machine identities, and groups at a time", action, MaxNamedActors)))
	}
	return issues
}
