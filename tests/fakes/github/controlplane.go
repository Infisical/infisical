package github

import (
	"strconv"
	"testing"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// ControlPlane is a test's view of one GitHub account inside fakenet.
//
// Everything generic comes from the embedded Scope: State, Seed, Fail, Calls,
// Received, and cleanup. Only the naming below is specific to GitHub.
type ControlPlane struct {
	*fakenet.Scope[Account]
}

// Open returns the account a credential addresses.
//
// The caller passes the credential rather than the fixture, so this package stays
// independent of how a connection was created.
func Open(tt *testing.T, adminURL, credential string) *ControlPlane {
	tt.Helper()
	return &ControlPlane{fakenet.Open[Account](tt, adminURL, Service.Host(), credential)}
}

// Repo is a repository's secrets. Nil when the sync has never touched it, which is
// itself the assertion in a test about a sync that should not have run.
func (cp *ControlPlane) Repo(tt *testing.T, full string) *Store {
	tt.Helper()
	return cp.State(tt).Stores["repos/"+full]
}

// OrgSecrets is an organization's secrets.
func (cp *ControlPlane) OrgSecrets(tt *testing.T, org string) *Store {
	tt.Helper()
	return cp.State(tt).Stores["orgs/"+org]
}

// RepoOfType is a repository's secrets of a type GitHub keeps apart from Actions
// secrets, such as Dependabot.
func (cp *ControlPlane) RepoOfType(tt *testing.T, full, secretType string) *Store {
	tt.Helper()
	return cp.State(tt).Stores["repos/"+full+"/"+secretType]
}

// OrgSecretsOfType is an organization's secrets of a type GitHub keeps apart from
// Actions secrets, such as Codespaces.
func (cp *ControlPlane) OrgSecretsOfType(tt *testing.T, org, secretType string) *Store {
	tt.Helper()
	return cp.State(tt).Stores["orgs/"+org+"/"+secretType]
}

// Env is a repository environment's secrets.
func (cp *ControlPlane) Env(tt *testing.T, full, env string) *Store {
	tt.Helper()
	return cp.State(tt).Stores["repos/"+full+"/envs/"+env]
}

// RepoSecret seeds a secret that is already at the destination before Infisical
// touches it. The case a stub cannot express: a prune has to leave it alone.
func RepoSecret(repo, name, value string) any {
	return Account{Stores: map[string]*Store{
		"repos/" + repo: {Secrets: map[string]Secret{name: {Value: value}}},
	}}
}

// Login sets what GET /user reports.
func Login(login string) any { return Account{Login: login} }

// Repository is what a repository holds beyond its secrets. Nil when nothing seeded or touched it.
func (cp *ControlPlane) Repository(tt *testing.T, full string) *Repo {
	tt.Helper()
	return cp.State(tt).Repos[full]
}

// RepoAt seeds a repository whose branch is at a commit, with the files every archive of it holds.
func RepoAt(repo, branch, sha string, files map[string]string) any {
	return Account{Repos: map[string]*Repo{
		repo: {Branches: map[string]Commit{branch: {SHA: sha, Message: "commit " + sha[:7]}}, Files: files},
	}}
}

// PullRequestAt seeds a pull request whose head is at a commit.
func PullRequestAt(repo string, number int, sha string) any {
	return Account{Repos: map[string]*Repo{
		repo: {PullRequests: map[string]Commit{strconv.Itoa(number): {SHA: sha}}},
	}}
}
