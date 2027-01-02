// Package models holds the project events a client can follow over
// server-sent events and the rules for matching one to a subscription.
package models

import (
	"fmt"

	"github.com/bmatcuk/doublestar/v4"
)

// Event names a change in a project.
type Event string

const (
	SecretCreate         Event = "secret:create"
	SecretUpdate         Event = "secret:update"
	SecretDelete         Event = "secret:delete"
	SecretImportMutation Event = "secret:import-mutation"
)

func ParseEvent(name string) (Event, error) {
	switch event := Event(name); event {
	case SecretCreate, SecretUpdate, SecretDelete, SecretImportMutation:
		return event, nil
	default:
		return "", fmt.Errorf("unknown project event %q", name)
	}
}

// CarriesSecretKeys reports whether clients are told which secrets changed.
func (e Event) CarriesSecretKeys() bool {
	return e != SecretImportMutation
}

// Payload is what a publisher sends on the event bus when secrets change. The
// JSON shape is shared with the TypeScript backend.
type Payload struct {
	Type        Event    `json:"type"`
	ProjectID   string   `json:"projectId"`
	SecretPath  string   `json:"secretPath"`
	Environment string   `json:"environment"`
	SecretKeys  []string `json:"secretKeys,omitempty"`
}

// Registration is one event a subscriber asked for. An empty EnvironmentSlug
// means every environment; an empty SecretPath means every path.
type Registration struct {
	Event           Event
	EnvironmentSlug string
	SecretPath      string
}

// AllEnvironments reports whether the registration spans every environment of the project.
func (r Registration) AllEnvironments() bool {
	return r.EnvironmentSlug == ""
}

// PermissionPath is the secret path the subscriber must be allowed to follow.
func (r Registration) PermissionPath() string {
	if r.SecretPath == "" {
		return "/"
	}
	return r.SecretPath
}

// Matches reports whether the payload is the event, environment and path the
// registration asked for. SecretPath is a glob.
func (r Registration) Matches(p *Payload) bool {
	if r.Event != p.Type {
		return false
	}
	if r.EnvironmentSlug != "" && r.EnvironmentSlug != p.Environment {
		return false
	}
	if r.SecretPath == "" {
		return true
	}
	matched, err := doublestar.Match(r.SecretPath, p.SecretPath)
	return err == nil && matched
}
