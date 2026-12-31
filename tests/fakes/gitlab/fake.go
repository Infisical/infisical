package gitlab

import (
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// Service answers for a self-managed GitLab, whose host a connection names in its
// instance URL. gitlab.com itself belongs to the oauth fake.
var Service = service{}

type service struct{}

func (service) Host() string { return "gitlab.harness.test" }

// Scope is the access token. An OAuth connection sends it as a bearer token.
func (service) Scope(r *http.Request) (string, bool) {
	if token := r.Header.Get("PRIVATE-TOKEN"); token != "" {
		return token, true
	}
	return strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
}

func (service) New(events fakenet.Emitter) fakenet.Fake {
	a := &Account{Username: "harness", Projects: map[string]*Project{}, events: events}
	a.mux = a.routes()
	return a
}

func (a *Account) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.mux.ServeHTTP(w, r)
}

// routes answers a project by its ID or its URL-encoded path, as GitLab does.
func (a *Account) routes() *http.ServeMux {
	mux := http.NewServeMux()

	// Creating a GitLab app connection calls this to check the token.
	mux.HandleFunc("GET /api/v4/user", a.currentUser)

	mux.HandleFunc("GET /api/v4/projects", a.listProjects)
	mux.HandleFunc("GET /api/v4/projects/{project}", a.onProject(a.showProject))

	mux.HandleFunc("POST /api/v4/projects/{project}/hooks", a.onProject(a.addHook))
	mux.HandleFunc("PUT /api/v4/projects/{project}/hooks/{hook}", a.onProject(a.editHook))
	mux.HandleFunc("DELETE /api/v4/projects/{project}/hooks/{hook}", a.onProject(a.removeHook))

	mux.HandleFunc("GET /api/v4/projects/{project}/repository/commits/{sha}", a.onProject(a.showCommit))
	mux.HandleFunc("GET /api/v4/projects/{project}/repository/commits/{sha}/diff", a.onProject(a.showDiff))

	return mux
}

type projectHandler func(w http.ResponseWriter, r *http.Request, path string, p *Project)

func (a *Account) onProject(next projectHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ref := r.PathValue("project")
		for projectPath, p := range a.Projects {
			if projectPath == ref || strconv.Itoa(p.ID) == ref {
				next(w, r, projectPath, p)
				return
			}
		}
		writeErr(w, http.StatusNotFound, "404 Project Not Found")
	}
}

func (a *Account) currentUser(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"id": 1, "username": a.Username, "name": a.Username, "state": "active", "email": a.Username + "@" + Service.Host(),
	})
}

// listProjects ignores the membership and archived filters: every project the fake holds is
// active and has the user as a member. Both ID bounds are exclusive.
func (a *Account) listProjects(w http.ResponseWriter, r *http.Request) {
	after, before := 0, math.MaxInt
	for name, bound := range map[string]*int{"id_after": &after, "id_before": &before} {
		if v := r.URL.Query().Get(name); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil {
				writeErr(w, http.StatusBadRequest, name+" is invalid")
				return
			}
			*bound = n
		}
	}
	out := []map[string]any{}
	for _, projectPath := range slices.Sorted(maps.Keys(a.Projects)) {
		if id := a.Projects[projectPath].ID; id <= after || id >= before {
			continue
		}
		out = append(out, projectJSON(projectPath, a.Projects[projectPath]))
	}
	writePage(w, r, out)
}

func (a *Account) showProject(w http.ResponseWriter, _ *http.Request, projectPath string, p *Project) {
	writeJSON(w, http.StatusOK, projectJSON(projectPath, p))
}

// hookInput is the body of a hook create or edit. An edit keeps what it leaves out.
type hookInput struct {
	URL                   string  `json:"url"`
	Name                  *string `json:"name"`
	Token                 *string `json:"token"`
	PushEvents            *bool   `json:"push_events"`
	EnableSSLVerification *bool   `json:"enable_ssl_verification"`
	CustomHeaders         []struct {
		Key   string `json:"key"`
		Value string `json:"value"`
	} `json:"custom_headers"`
}

func (in hookInput) applyTo(h *Hook) {
	h.URL = in.URL
	setIfSent(&h.Name, in.Name)
	setIfSent(&h.Token, in.Token)
	setIfSent(&h.PushEvents, in.PushEvents)
	setIfSent(&h.EnableSSLVerification, in.EnableSSLVerification)
	if in.CustomHeaders != nil {
		h.CustomHeaders = map[string]string{}
		for _, header := range in.CustomHeaders {
			h.CustomHeaders[header.Key] = header.Value
		}
	}
}

func setIfSent[T any](dst, sent *T) {
	if sent != nil {
		*dst = *sent
	}
}

func readHook(w http.ResponseWriter, r *http.Request) (hookInput, bool) {
	var in hookInput
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeErr(w, http.StatusBadRequest, "400 Bad request - "+err.Error())
		return in, false
	}
	if in.URL == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "url is missing"})
		return in, false
	}
	if u, err := url.Parse(in.URL); err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		writeErr(w, http.StatusUnprocessableEntity, "Invalid url given")
		return in, false
	}
	return in, true
}

func (a *Account) addHook(w http.ResponseWriter, r *http.Request, projectPath string, p *Project) {
	in, ok := readHook(w, r)
	if !ok {
		return
	}
	a.nextID++
	h := Hook{ID: a.nextID, PushEvents: true, EnableSSLVerification: true, CustomHeaders: map[string]string{}}
	in.applyTo(&h)
	p.Hooks = append(p.Hooks, h)
	a.events.Publish(HookCreated{HookDetail{Project: projectPath, HookID: h.ID, URL: h.URL}})
	writeJSON(w, http.StatusCreated, hookJSON(p, h))
}

func (a *Account) editHook(w http.ResponseWriter, r *http.Request, projectPath string, p *Project) {
	i, ok := findHook(w, r, p)
	if !ok {
		return
	}
	in, ok := readHook(w, r)
	if !ok {
		return
	}
	in.applyTo(&p.Hooks[i])
	a.events.Publish(HookUpdated{HookDetail{Project: projectPath, HookID: p.Hooks[i].ID, URL: p.Hooks[i].URL}})
	writeJSON(w, http.StatusOK, hookJSON(p, p.Hooks[i]))
}

func (a *Account) removeHook(w http.ResponseWriter, r *http.Request, projectPath string, p *Project) {
	i, ok := findHook(w, r, p)
	if !ok {
		return
	}
	removed := p.Hooks[i]
	p.Hooks = slices.Delete(p.Hooks, i, i+1)
	a.events.Publish(HookRemoved{HookDetail{Project: projectPath, HookID: removed.ID, URL: removed.URL}})
	w.WriteHeader(http.StatusNoContent)
}

func findHook(w http.ResponseWriter, r *http.Request, p *Project) (int, bool) {
	i := slices.IndexFunc(p.Hooks, func(h Hook) bool { return strconv.Itoa(h.ID) == r.PathValue("hook") })
	if i < 0 {
		writeErr(w, http.StatusNotFound, "404 Not found")
	}
	return i, i >= 0
}

func (a *Account) showCommit(w http.ResponseWriter, r *http.Request, _ string, p *Project) {
	if c, ok := findCommit(w, r, p); ok {
		writeJSON(w, http.StatusOK, map[string]any{
			"id": c.ID, "short_id": c.ID[:min(8, len(c.ID))], "title": title(c.Message), "message": c.Message,
			"parent_ids": nonNil(c.ParentIDs), "author_name": authorName, "author_email": authorEmail,
		})
	}
}

func (a *Account) showDiff(w http.ResponseWriter, r *http.Request, _ string, p *Project) {
	c, ok := findCommit(w, r, p)
	if !ok {
		return
	}
	out := []map[string]any{}
	for _, f := range c.Files {
		out = append(out, map[string]any{
			"diff": f.diff(), "old_path": f.Path, "new_path": f.Path, "a_mode": "0", "b_mode": "100644",
			"new_file": true, "renamed_file": false, "deleted_file": false, "too_large": false, "collapsed": false,
		})
	}
	writePage(w, r, out)
}

func findCommit(w http.ResponseWriter, r *http.Request, p *Project) (Commit, bool) {
	for _, c := range p.Commits {
		if c.ID == r.PathValue("sha") {
			return c, true
		}
	}
	writeErr(w, http.StatusNotFound, "404 Commit Not Found")
	return Commit{}, false
}

func (a *Account) Snapshot() ([]byte, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return json.Marshal(a)
}

// Seed merges a partial account in, so a test names only what it cares about.
func (a *Account) Seed(raw []byte) error {
	var in seedState
	if err := json.Unmarshal(raw, &in); err != nil {
		return err
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	for projectPath, p := range in.Projects {
		dst, ok := a.Projects[projectPath]
		if !ok {
			a.nextID++
			dst = &Project{ID: a.nextID}
			a.Projects[projectPath] = dst
		}
		for _, c := range p.Commits {
			if c.ParentIDs == nil && len(dst.Commits) > 0 {
				c.ParentIDs = []string{dst.Commits[len(dst.Commits)-1].ID}
			}
			dst.Commits = append(dst.Commits, c)
		}
	}
	return nil
}

const (
	defaultBranch = "main"
	authorName    = "Harness Committer"
	authorEmail   = "committer@gitlab.harness.test"
)

func pushEvent(projectPath string, p *Project, commits []Commit) map[string]any {
	pushed := make([]map[string]any, 0, len(commits))
	for _, c := range commits {
		added := make([]string, 0, len(c.Files))
		for _, f := range c.Files {
			added = append(added, f.Path)
		}
		pushed = append(pushed, map[string]any{
			"id": c.ID, "message": c.Message, "title": title(c.Message), "timestamp": time.Now().UTC().Format(time.RFC3339),
			"url":    webURL(projectPath) + "/-/commit/" + c.ID,
			"author": map[string]string{"name": authorName, "email": authorEmail},
			"added":  added, "modified": []string{}, "removed": []string{},
		})
	}

	head := commits[len(commits)-1].ID
	before := strings.Repeat("0", 40)
	if i := len(p.Commits) - len(commits) - 1; i >= 0 {
		before = p.Commits[i].ID
	}
	return map[string]any{
		"object_kind": "push", "event_name": "push",
		"before": before, "after": head, "checkout_sha": head, "ref": "refs/heads/" + defaultBranch,
		"user_name": authorName, "user_email": authorEmail,
		"project_id": p.ID,
		"project": map[string]any{
			"id": p.ID, "name": path.Base(projectPath), "path_with_namespace": projectPath,
			"namespace": path.Dir(projectPath), "default_branch": defaultBranch, "web_url": webURL(projectPath),
		},
		"commits": pushed, "total_commits_count": len(commits),
	}
}

func projectJSON(projectPath string, p *Project) map[string]any {
	return map[string]any{
		"id": p.ID, "name": path.Base(projectPath), "path": path.Base(projectPath),
		"path_with_namespace": projectPath, "namespace": map[string]any{"full_path": path.Dir(projectPath)},
		"archived": false, "default_branch": defaultBranch, "web_url": webURL(projectPath),
	}
}

// hookJSON leaves out the token and the custom header values, as GitLab does.
func hookJSON(p *Project, h Hook) map[string]any {
	headers := []map[string]string{}
	for _, key := range slices.Sorted(maps.Keys(h.CustomHeaders)) {
		headers = append(headers, map[string]string{"key": key})
	}
	return map[string]any{
		"id": h.ID, "project_id": p.ID, "url": h.URL, "name": h.Name, "push_events": h.PushEvents,
		"enable_ssl_verification": h.EnableSSLVerification, "custom_headers": headers,
	}
}

func webURL(projectPath string) string { return "https://" + Service.Host() + "/" + projectPath }

func title(message string) string {
	first, _, _ := strings.Cut(message, "\n")
	return first
}

// writePage answers one page the way GitLab's offset pagination does: 20 items by default
// and at most 100, with a Link header naming the next page while there is one.
func writePage(w http.ResponseWriter, r *http.Request, items []map[string]any) {
	page, perPage := queryInt(r, "page", 1), min(queryInt(r, "per_page", 20), 100)
	start := min((page-1)*perPage, len(items))
	end := min(start+perPage, len(items))
	nextPage := ""
	if end < len(items) {
		nextPage = strconv.Itoa(page + 1)
		q := r.URL.Query()
		q.Set("page", nextPage)
		q.Set("per_page", strconv.Itoa(perPage))
		w.Header().Set("Link", fmt.Sprintf(`<https://%s%s?%s>; rel="next"`, Service.Host(), r.URL.EscapedPath(), q.Encode()))
	}
	w.Header().Set("X-Page", strconv.Itoa(page))
	w.Header().Set("X-Per-Page", strconv.Itoa(perPage))
	w.Header().Set("X-Next-Page", nextPage)
	w.Header().Set("X-Total", strconv.Itoa(len(items)))
	writeJSON(w, http.StatusOK, items[start:end])
}

func queryInt(r *http.Request, name string, fallback int) int {
	n, err := strconv.Atoi(r.URL.Query().Get(name))
	if err != nil || n < 1 {
		return fallback
	}
	return n
}

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func writeErr(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"message": message})
}
