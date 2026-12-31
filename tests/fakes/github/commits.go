package github

import (
	"fmt"
	"net/http"
	"strings"
	"time"
)

func (a *Account) commitRoutes(mux *http.ServeMux) {
	const repo = "/repos/{owner}/{repo}"
	mux.HandleFunc("GET "+repo+"/commits/{ref}", a.commit)
	mux.HandleFunc("GET "+repo+"/compare/{basehead}", a.compare)
}

// resolve finds a commit by sha or branch name. A head seeded without its changes is still a commit.
func (repo *Repo) resolve(ref string) (CommitDetail, bool) {
	if head, ok := repo.Branches[ref]; ok {
		ref = head.SHA
	}
	if commit, ok := repo.Commits[ref]; ok {
		return commit, true
	}
	for _, heads := range []map[string]Commit{repo.Branches, repo.PullRequests} {
		for _, head := range heads {
			if head.SHA == ref {
				return CommitDetail{Commit: head}, true
			}
		}
	}
	return CommitDetail{}, false
}

func commitJSON(commit CommitDetail) map[string]any {
	parents := []map[string]any{}
	for _, sha := range commit.Parents {
		parents = append(parents, map[string]any{"sha": sha})
	}
	return map[string]any{
		"sha": commit.SHA,
		"commit": map[string]any{
			"message": commit.Message,
			"author": map[string]any{
				"name":  commit.Author.Name,
				"email": commit.Author.Email,
				"date":  commit.Author.Date.UTC().Format(time.RFC3339),
			},
		},
		"parents": parents,
	}
}

// commit serves a commit and the files it changed, a page of files at a time.
func (a *Account) commit(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	repo := a.existing(w, r)
	if repo == nil {
		return
	}
	commit, ok := repo.resolve(r.PathValue("ref"))
	if !ok {
		writeErr(w, http.StatusUnprocessableEntity, "No commit found for SHA: "+r.PathValue("ref"))
		return
	}
	files := []map[string]any{}
	for _, file := range page(w, r, commit.Files) {
		additions, deletions := file.lineCounts()
		files = append(files, map[string]any{
			"filename": file.Filename, "status": file.Status, "patch": file.Patch,
			"additions": additions, "deletions": deletions, "changes": additions + deletions,
		})
	}
	body := commitJSON(commit)
	body["files"] = files
	writeJSON(w, http.StatusOK, body)
}

func (f CommitFile) lineCounts() (additions, deletions int) {
	for line := range strings.Lines(f.Patch) {
		switch line[0] {
		case '+':
			additions++
		case '-':
			deletions++
		}
	}
	return additions, deletions
}

// compare lists the commits the head has and the base does not, oldest first, a page at a time.
func (a *Account) compare(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	repo := a.existing(w, r)
	if repo == nil {
		return
	}
	baseRef, headRef, _ := strings.Cut(r.PathValue("basehead"), "...")
	base, baseFound := repo.resolve(baseRef)
	head, headFound := repo.resolve(headRef)
	if !baseFound || !headFound {
		writeErr(w, http.StatusNotFound, "Not Found")
		return
	}
	ahead := repo.missingFrom(base, head)
	behind := repo.missingFrom(head, base)
	status := "identical"
	switch {
	case len(ahead) > 0 && len(behind) > 0:
		status = "diverged"
	case len(ahead) > 0:
		status = "ahead"
	case len(behind) > 0:
		status = "behind"
	}
	commits := []map[string]any{}
	for _, commit := range page(w, r, ahead) {
		commits = append(commits, commitJSON(commit))
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status":        status,
		"ahead_by":      len(ahead),
		"behind_by":     len(behind),
		"total_commits": len(ahead),
		"base_commit":   commitJSON(base),
		"commits":       commits,
	})
}

// missingFrom lists the commits reachable from tip and not from base, parents before children.
func (repo *Repo) missingFrom(base, tip CommitDetail) []CommitDetail {
	seen := map[string]bool{}
	var out []CommitDetail
	var visit func(commit CommitDetail)
	visit = func(commit CommitDetail) {
		if seen[commit.SHA] {
			return
		}
		seen[commit.SHA] = true
		for _, sha := range commit.Parents {
			if parent, ok := repo.resolve(sha); ok {
				visit(parent)
			}
		}
		out = append(out, commit)
	}
	visit(base)
	out = nil
	visit(tip)
	return out
}

// CommitAt seeds a commit on top of its parents, so it can be read and compared.
func CommitAt(repo string, commit CommitDetail) any {
	return Account{Repos: map[string]*Repo{repo: {Commits: map[string]CommitDetail{commit.SHA: commit}}}}
}

// FileAdded is a new file in a commit, with the diff GitHub shows for it.
func FileAdded(name, content string) CommitFile {
	lines := strings.Split(strings.TrimSuffix(content, "\n"), "\n")
	return CommitFile{
		Filename: name,
		Status:   "added",
		Patch:    fmt.Sprintf("@@ -0,0 +1,%d @@\n+%s", len(lines), strings.Join(lines, "\n+")),
	}
}
