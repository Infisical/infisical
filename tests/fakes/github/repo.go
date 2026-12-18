package github

import (
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
)

func (a *Account) repoRoutes(mux *http.ServeMux) {
	const repo = "/repos/{owner}/{repo}"
	mux.HandleFunc("GET "+repo+"/branches/{branch}", a.branch)
	mux.HandleFunc("GET "+repo+"/tarball/{ref}", a.tarball)
	mux.HandleFunc("GET "+repo+"/branches", a.branches)
	mux.HandleFunc("GET "+repo+"/pulls/{number}", a.pullRequest)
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

func (a *Account) pullRequest(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	repo := a.existing(w, r)
	if repo == nil {
		return
	}
	commit, ok := repo.PullRequests[r.PathValue("number")]
	if !ok {
		writeErr(w, http.StatusNotFound, "Not Found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"number": r.PathValue("number"),
		"head":   map[string]any{"sha": commit.SHA},
	})
}

// tarball redirects to the download host, as GitHub does. The link is all Infisical reads:
// the run's executor downloads from it, so the fake serves no archive.
func (a *Account) tarball(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.existing(w, r) == nil {
		return
	}
	w.Header().Set("Location", ArchiveURL(repoName(r), r.PathValue("ref")))
	w.WriteHeader(http.StatusFound)
}

// ArchiveURL is where the fake says a repository's archive at ref is downloaded from.
func ArchiveURL(repository, ref string) string {
	return "https://codeload.github.com/" + repository + "/legacy.tar.gz/" + ref
}

// branches lists a repository's branches by name, a page at a time.
func (a *Account) branches(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	repo := a.existing(w, r)
	if repo == nil {
		return
	}
	names := make([]string, 0, len(repo.Branches))
	for name := range repo.Branches {
		names = append(names, name)
	}
	slices.Sort(names)
	out := []map[string]any{}
	for _, name := range page(w, r, names) {
		out = append(out, map[string]any{"name": name, "commit": map[string]any{"sha": repo.Branches[name].SHA}})
	}
	writeJSON(w, http.StatusOK, out)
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
