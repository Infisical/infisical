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
	mux.HandleFunc("GET "+repo+"/issues/{number}/comments", a.comments)
	mux.HandleFunc("PATCH "+repo+"/issues/comments/{id}", a.editComment)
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
	comment := Comment{ID: len(repo.Comments) + 1, Number: number, Body: in.Body}
	repo.Comments = append(repo.Comments, comment)
	a.events.Publish(CommentPosted{Repo: repoName(r), Comment: comment})
	writeJSON(w, http.StatusCreated, commentJSON(comment))
}

// Every comment here was written with an installation token of the IaC App, which is how GitHub attributes it.
func commentJSON(comment Comment) map[string]any {
	appID, _ := strconv.Atoi(IacAppID)
	return map[string]any{
		"id":                       comment.ID,
		"body":                     comment.Body,
		"performed_via_github_app": map[string]any{"id": appID},
	}
}

// comments lists an issue's or pull request's comments, oldest first, a page at a time.
func (a *Account) comments(w http.ResponseWriter, r *http.Request) {
	number, err := strconv.Atoi(r.PathValue("number"))
	if err != nil {
		writeErr(w, http.StatusNotFound, "Not Found")
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	repo := a.existing(w, r)
	if repo == nil {
		return
	}
	byID := map[string]Comment{}
	ids := []string{}
	for _, comment := range repo.Comments {
		if comment.Number == number {
			id := strconv.Itoa(comment.ID)
			byID[id] = comment
			ids = append(ids, id)
		}
	}
	out := []map[string]any{}
	for _, id := range page(w, r, ids) {
		out = append(out, commentJSON(byID[id]))
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *Account) editComment(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Body string `json:"body"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || in.Body == "" {
		writeErr(w, http.StatusUnprocessableEntity, "Validation Failed")
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	repo := a.existing(w, r)
	if repo == nil {
		return
	}
	id, _ := strconv.Atoi(r.PathValue("id"))
	at := slices.IndexFunc(repo.Comments, func(c Comment) bool { return c.ID == id })
	if at < 0 {
		writeErr(w, http.StatusNotFound, "Not Found")
		return
	}
	repo.Comments[at].Body = in.Body
	a.events.Publish(CommentEdited{Repo: repoName(r), Comment: repo.Comments[at]})
	writeJSON(w, http.StatusOK, commentJSON(repo.Comments[at]))
}
