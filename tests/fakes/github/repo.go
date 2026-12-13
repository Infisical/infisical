package github

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"strings"
)

func (a *Account) repoRoutes(mux *http.ServeMux) {
	const repo = "/repos/{owner}/{repo}"
	mux.HandleFunc("GET "+repo+"/branches/{branch}", a.branch)
	mux.HandleFunc("GET "+repo+"/tarball/{ref}", a.tarball)
	mux.HandleFunc("POST "+repo+"/hooks", a.createHook)
	mux.HandleFunc("DELETE "+repo+"/hooks/{id}", a.deleteHook)
	mux.HandleFunc("POST "+repo+"/statuses/{sha}", a.setStatus)
	mux.HandleFunc("POST "+repo+"/issues/{number}/comments", a.comment)
}

// repo returns a repository, creating it on first touch so a seed can name one. Routes
// that read use existing instead: GitHub answers 404 for a repository it does not have.
func (a *Account) repo(name string) *Repo {
	if a.Repos == nil {
		a.Repos = map[string]*Repo{}
	}
	if a.Repos[name] == nil {
		a.Repos[name] = &Repo{Branches: map[string]Commit{}, Files: map[string]string{}}
	}
	return a.Repos[name]
}

func repoName(r *http.Request) string { return r.PathValue("owner") + "/" + r.PathValue("repo") }

func (a *Account) existing(w http.ResponseWriter, r *http.Request) *Repo {
	repo := a.Repos[repoName(r)]
	if repo == nil {
		writeErr(w, http.StatusNotFound, "Not Found")
	}
	return repo
}

func (a *Account) branch(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	repo := a.existing(w, r)
	if repo == nil {
		return
	}
	commit, ok := repo.Branches[r.PathValue("branch")]
	if !ok {
		writeErr(w, http.StatusNotFound, "Branch not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"name":   r.PathValue("branch"),
		"commit": map[string]any{"sha": commit.SHA, "commit": map[string]any{"message": commit.Message}},
	})
}

// tarball answers with the archive itself. GitHub redirects to a download host first;
// the client under test accepts either.
func (a *Account) tarball(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	repo := a.existing(w, r)
	if repo == nil {
		return
	}
	ref := r.PathValue("ref")
	root := strings.ReplaceAll(repoName(r), "/", "-") + "-" + ref[:min(7, len(ref))] + "/"

	var archive bytes.Buffer
	zipped := gzip.NewWriter(&archive)
	out := tar.NewWriter(zipped)
	_ = out.WriteHeader(&tar.Header{Name: root, Typeflag: tar.TypeDir, Mode: 0o755})
	paths := make([]string, 0, len(repo.Files))
	for path := range repo.Files {
		paths = append(paths, path)
	}
	slices.Sort(paths)
	for _, path := range paths {
		content := repo.Files[path]
		_ = out.WriteHeader(&tar.Header{Name: root + path, Typeflag: tar.TypeReg, Mode: 0o644, Size: int64(len(content))})
		_, _ = out.Write([]byte(content))
	}
	_ = out.Close()
	_ = zipped.Close()

	w.Header().Set("Content-Type", "application/x-gzip")
	_, _ = w.Write(archive.Bytes())
}

func (a *Account) createHook(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Events []string `json:"events"`
		Config struct {
			URL    string `json:"url"`
			Secret string `json:"secret"`
		} `json:"config"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || in.Config.URL == "" {
		writeErr(w, http.StatusUnprocessableEntity, "Validation Failed")
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	repo := a.existing(w, r)
	if repo == nil {
		return
	}
	a.lastHookID++
	hook := Hook{ID: a.lastHookID, URL: in.Config.URL, Secret: in.Config.Secret, Events: in.Events}
	repo.Hooks = append(repo.Hooks, hook)
	a.events.Publish(HookCreated{Repo: repoName(r), Hook: hook})
	writeJSON(w, http.StatusCreated, map[string]any{"id": hook.ID, "active": true})
}

func (a *Account) deleteHook(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	repo := a.existing(w, r)
	if repo == nil {
		return
	}
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	at := slices.IndexFunc(repo.Hooks, func(hook Hook) bool { return hook.ID == id })
	if at < 0 {
		writeErr(w, http.StatusNotFound, "Not Found")
		return
	}
	repo.Hooks = slices.Delete(repo.Hooks, at, at+1)
	a.events.Publish(HookDeleted{Repo: repoName(r), ID: id})
	w.WriteHeader(http.StatusNoContent)
}

func (a *Account) setStatus(w http.ResponseWriter, r *http.Request) {
	var in struct {
		State       string `json:"state"`
		Description string `json:"description"`
		Context     string `json:"context"`
		TargetURL   string `json:"target_url"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil ||
		!slices.Contains([]string{"error", "failure", "pending", "success"}, in.State) {
		writeErr(w, http.StatusUnprocessableEntity, "Validation Failed")
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	repo := a.existing(w, r)
	if repo == nil {
		return
	}
	status := CommitStatus{
		SHA: r.PathValue("sha"), State: in.State, Description: in.Description, Context: in.Context, TargetURL: in.TargetURL,
	}
	repo.Statuses = append(repo.Statuses, status)
	a.events.Publish(CommitStatusSet{Repo: repoName(r), CommitStatus: status})
	writeJSON(w, http.StatusCreated, map[string]any{"state": in.State})
}

func (a *Account) comment(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Body string `json:"body"`
	}
	number, numberErr := strconv.Atoi(r.PathValue("number"))
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || numberErr != nil || in.Body == "" {
		writeErr(w, http.StatusUnprocessableEntity, "Validation Failed")
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	repo := a.existing(w, r)
	if repo == nil {
		return
	}
	comment := Comment{Number: number, Body: in.Body}
	repo.Comments = append(repo.Comments, comment)
	a.events.Publish(CommentPosted{Repo: repoName(r), Comment: comment})
	writeJSON(w, http.StatusCreated, map[string]any{"id": len(repo.Comments)})
}
