// Package gitlab fakes the parts of GitLab's REST API that Infisical calls: the token
// check an App Connection makes, the projects a token can reach, a project's webhooks,
// and the commits and diffs a push scan reads.
package gitlab

import (
	"fmt"
	"net/http"
	"strings"
	"sync"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// Account is one GitLab user and the projects it is a member of, addressed by the access
// token a test invented.
type Account struct {
	Username string `json:"username"`
	// Projects are keyed by their full path, such as acme/app.
	Projects map[string]*Project `json:"projects"`

	mu     sync.Mutex
	mux    *http.ServeMux
	events fakenet.Emitter
	nextID int
}

type Project struct {
	ID      int      `json:"id"`
	Hooks   []Hook   `json:"hooks"`
	Commits []Commit `json:"commits"`
}

// Hook is a project webhook. GitLab never returns Token or the values of CustomHeaders;
// the admin API carries them so a test can send what GitLab would.
type Hook struct {
	ID                    int               `json:"id"`
	URL                   string            `json:"url"`
	Name                  string            `json:"name"`
	Token                 string            `json:"token"`
	PushEvents            bool              `json:"pushEvents"`
	EnableSSLVerification bool              `json:"enableSslVerification"`
	CustomHeaders         map[string]string `json:"customHeaders"`
}

type Commit struct {
	ID        string   `json:"id"`
	Message   string   `json:"message"`
	ParentIDs []string `json:"parentIds"`
	Files     []File   `json:"files"`
}

// File is a file a commit added, with its whole content.
type File struct {
	Path    string `json:"path"`
	Content string `json:"content"`
}

// diff is the file's patch as GitLab returns it, which starts at the hunk header.
func (f File) diff() string {
	lines := strings.Split(strings.TrimSuffix(f.Content, "\n"), "\n")
	return fmt.Sprintf("@@ -0,0 +1,%d @@\n+%s\n", len(lines), strings.Join(lines, "\n+"))
}

// seedState is the shape Seed reads, without the lock Account carries.
type seedState struct {
	Projects map[string]*Project `json:"projects,omitempty"`
}

// WithProject is a seed fragment holding one project. Seeding a project again adds the
// commits to it.
func WithProject(path string, commits ...Commit) any {
	return seedState{Projects: map[string]*Project{path: {Commits: commits}}}
}
