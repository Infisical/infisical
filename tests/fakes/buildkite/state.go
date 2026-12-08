// Package buildkite fakes the parts of Buildkite's REST API that Infisical calls: the
// token check an App Connection makes, the organization and cluster pickers, and a
// cluster's secrets, which a secret sync writes.
package buildkite

import (
	"net/http"
	"sync"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// Account is one Buildkite API access token and the organizations it can reach,
// addressed by the token a test invented.
type Account struct {
	Scopes        []string                 `json:"scopes"`
	Organizations map[string]*Organization `json:"organizations"`

	mu     sync.Mutex
	mux    *http.ServeMux
	events fakenet.Emitter
	nextID int
}

// Organization is keyed by its slug.
type Organization struct {
	Name     string              `json:"name"`
	Clusters map[string]*Cluster `json:"clusters"`
}

// Cluster is keyed by its ID.
type Cluster struct {
	Name    string   `json:"name"`
	Secrets []Secret `json:"secrets"`
}

// Secret is one Buildkite secret. Buildkite never returns Value; the admin API carries it
// so a test can assert on what was delivered.
type Secret struct {
	ID          string `json:"id"`
	Key         string `json:"key"`
	Value       string `json:"value"`
	Description string `json:"description,omitempty"`
	Policy      string `json:"policy,omitempty"`
}

// seedState is the shape Seed reads, without the lock Account carries.
type seedState struct {
	Scopes        []string                 `json:"scopes,omitempty"`
	Organizations map[string]*Organization `json:"organizations,omitempty"`
}

// WithCluster is a seed fragment holding one cluster and its secrets.
func WithCluster(orgSlug, clusterID, clusterName string, secrets ...Secret) any {
	return seedState{Organizations: map[string]*Organization{
		orgSlug: {Name: orgSlug, Clusters: map[string]*Cluster{clusterID: {Name: clusterName, Secrets: secrets}}},
	}}
}

// WithScopes is a seed fragment that replaces the token's scopes.
func WithScopes(scopes ...string) any {
	return seedState{Scopes: scopes}
}
