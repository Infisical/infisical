package github

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"testing"
	"unicode/utf8"
)

// GitHub's documented limits on a check run.
const (
	maxAnnotationsPerRequest = 50
	maxCheckSummaryLength    = 65535
	maxCheckActions          = 3
	maxActionLabel           = 20
	maxActionDescription     = 40
	maxActionIdentifier      = 20
)

var (
	checkStatuses    = []string{"queued", "in_progress", "completed"}
	annotationLevels = []string{"notice", "warning", "failure"}
	checkConclusions = []string{"action_required", "cancelled", "failure", "neutral", "success", "skipped", "timed_out"}
)

func (a *Account) checkRoutes(mux *http.ServeMux) {
	const repo = "/repos/{owner}/{repo}"
	mux.HandleFunc("POST "+repo+"/check-runs", a.createCheckRun)
	mux.HandleFunc("PATCH "+repo+"/check-runs/{id}", a.updateCheckRun)
	mux.HandleFunc("GET "+repo+"/commits/{ref}/check-runs", a.commitCheckRuns)
}

// checkRunInput is the body of a create or an update; a field left out keeps its value.
type checkRunInput struct {
	Name       *string `json:"name"`
	HeadSHA    string  `json:"head_sha"`
	ExternalID *string `json:"external_id"`
	DetailsURL *string `json:"details_url"`
	Status     *string `json:"status"`
	Conclusion *string `json:"conclusion"`
	Output     *struct {
		Title       *string           `json:"title"`
		Summary     *string           `json:"summary"`
		Text        *string           `json:"text"`
		Annotations []CheckAnnotation `json:"annotations"`
	} `json:"output"`
	Actions []CheckAction `json:"actions"`

	raw string
}

func (in checkRunInput) invalid() string {
	if in.Status != nil && !slices.Contains(checkStatuses, *in.Status) {
		return fmt.Sprintf("status %q is not one of %v", *in.Status, checkStatuses)
	}
	if in.Conclusion != nil && !slices.Contains(checkConclusions, *in.Conclusion) {
		return fmt.Sprintf("conclusion %q is not one of %v", *in.Conclusion, checkConclusions)
	}
	if in.Status != nil && *in.Status == "completed" && in.Conclusion == nil {
		return "a completed check run needs a conclusion"
	}
	if out := in.Output; out != nil {
		if out.Title == nil || out.Summary == nil {
			return "output needs a title and a summary"
		}
		if utf8.RuneCountInString(*out.Summary) > maxCheckSummaryLength {
			return "summary is too long"
		}
		if len(out.Annotations) > maxAnnotationsPerRequest {
			return fmt.Sprintf("no more than %d annotations are allowed per request", maxAnnotationsPerRequest)
		}
		for _, a := range out.Annotations {
			if a.Path == "" || a.Message == "" || a.StartLine < 1 || a.EndLine < a.StartLine ||
				!slices.Contains(annotationLevels, a.AnnotationLevel) {
				return fmt.Sprintf("annotation %+v needs a path, a line range, a level and a message", a)
			}
		}
	}
	if len(in.Actions) > maxCheckActions {
		return fmt.Sprintf("no more than %d actions are allowed", maxCheckActions)
	}
	for _, action := range in.Actions {
		if utf8.RuneCountInString(action.Label) > maxActionLabel ||
			utf8.RuneCountInString(action.Description) > maxActionDescription ||
			utf8.RuneCountInString(action.Identifier) > maxActionIdentifier {
			return fmt.Sprintf("action %q is too long", action.Identifier)
		}
	}
	return ""
}

func (in checkRunInput) applyTo(run *CheckRun) {
	set := func(dst *string, src *string) {
		if src != nil {
			*dst = *src
		}
	}
	run.Writes = append(run.Writes, in.raw)
	set(&run.Name, in.Name)
	set(&run.ExternalID, in.ExternalID)
	set(&run.DetailsURL, in.DetailsURL)
	set(&run.Status, in.Status)
	if in.Conclusion != nil {
		run.Status, run.Conclusion = "completed", *in.Conclusion
	}
	if in.Output != nil {
		set(&run.Title, in.Output.Title)
		set(&run.Summary, in.Output.Summary)
		set(&run.Text, in.Output.Text)
		// GitHub adds the annotations of a later update to the ones the run already has.
		run.Annotations = append(run.Annotations, in.Output.Annotations...)
	}
	if in.Actions != nil {
		run.Actions = in.Actions
	}
}

func checkRunJSON(run CheckRun) map[string]any {
	appID, _ := strconv.ParseInt(run.AppID, 10, 64)
	body := map[string]any{
		"id":          run.ID,
		"name":        run.Name,
		"head_sha":    run.HeadSHA,
		"external_id": run.ExternalID,
		"details_url": run.DetailsURL,
		"status":      run.Status,
		"conclusion":  nil,
		"output": map[string]any{
			"title": run.Title, "summary": run.Summary, "text": run.Text, "annotations_count": len(run.Annotations),
		},
		"app": map[string]any{"id": appID},
	}
	if run.Conclusion != "" {
		body["conclusion"] = run.Conclusion
	}
	return body
}

// checksWriter is the app a check run write comes from. GitHub takes one only from an app that
// was granted the Checks permission.
func checksWriter(w http.ResponseWriter, r *http.Request) *app {
	p := callingApp(r)
	if p == nil {
		writeErr(w, http.StatusForbidden, "You must authenticate via a GitHub App.")
		return nil
	}
	if p.permissions["checks"] != "write" {
		writeErr(w, http.StatusForbidden, "Resource not accessible by integration")
		return nil
	}
	return p
}

func decodeCheckRun(w http.ResponseWriter, r *http.Request) (checkRunInput, bool) {
	var in checkRunInput
	raw, err := io.ReadAll(r.Body)
	if err != nil || json.Unmarshal(raw, &in) != nil {
		writeErr(w, http.StatusBadRequest, "Problems parsing JSON")
		return in, false
	}
	in.raw = string(raw)
	if reason := in.invalid(); reason != "" {
		writeErr(w, http.StatusUnprocessableEntity, "Invalid request. "+reason)
		return in, false
	}
	return in, true
}

func (a *Account) createCheckRun(w http.ResponseWriter, r *http.Request) {
	writer := checksWriter(w, r)
	if writer == nil {
		return
	}
	in, ok := decodeCheckRun(w, r)
	if !ok {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	repo := a.existing(w, r)
	if repo == nil {
		return
	}
	if in.Name == nil || *in.Name == "" {
		writeErr(w, http.StatusUnprocessableEntity, "Invalid request. a check run needs a name")
		return
	}
	if _, found := repo.resolve(in.HeadSHA); !found {
		writeErr(w, http.StatusUnprocessableEntity, "No commit found for SHA: "+in.HeadSHA)
		return
	}
	run := CheckRun{ID: int64(len(repo.CheckRuns)) + 1, AppID: writer.id, HeadSHA: in.HeadSHA, Status: "queued"}
	in.applyTo(&run)
	repo.CheckRuns = append(repo.CheckRuns, run)
	detail := CheckRunDetail{Repo: repoName(r), CheckRun: run}
	a.events.Publish(CheckRunCreated{detail})
	if run.Conclusion != "" {
		a.events.Publish(CheckRunCompleted{detail})
	}
	writeJSON(w, http.StatusCreated, checkRunJSON(run))
}

// existingCheckRun is the run the path names, or nil after answering 404.
func (a *Account) existingCheckRun(w http.ResponseWriter, r *http.Request) *CheckRun {
	repo := a.existing(w, r)
	if repo == nil {
		return nil
	}
	for i := range repo.CheckRuns {
		if strconv.FormatInt(repo.CheckRuns[i].ID, 10) == r.PathValue("id") {
			return &repo.CheckRuns[i]
		}
	}
	writeErr(w, http.StatusNotFound, "Not Found")
	return nil
}

func (a *Account) updateCheckRun(w http.ResponseWriter, r *http.Request) {
	writer := checksWriter(w, r)
	if writer == nil {
		return
	}
	in, ok := decodeCheckRun(w, r)
	if !ok {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	run := a.existingCheckRun(w, r)
	if run == nil {
		return
	}
	in.applyTo(run)
	detail := CheckRunDetail{Repo: repoName(r), CheckRun: *run}
	a.events.Publish(CheckRunUpdated{detail})
	if in.Conclusion != nil {
		a.events.Publish(CheckRunCompleted{detail})
	}
	writeJSON(w, http.StatusOK, checkRunJSON(*run))
}

// commitCheckRuns lists a commit's check runs, newest first. Unless filter=all, only the newest
// run of each check counts.
func (a *Account) commitCheckRuns(w http.ResponseWriter, r *http.Request) {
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
	q := r.URL.Query()
	matching := slices.DeleteFunc(repo.checksOn(commit.SHA, q.Get("filter") != "all"), func(run CheckRun) bool {
		return (q.Has("check_name") && run.Name != q.Get("check_name")) ||
			(q.Has("app_id") && run.AppID != q.Get("app_id")) ||
			(q.Has("status") && run.Status != q.Get("status"))
	})
	runs := []map[string]any{}
	for _, run := range page(w, r, matching) {
		runs = append(runs, checkRunJSON(run))
	}
	writeJSON(w, http.StatusOK, map[string]any{"total_count": len(matching), "check_runs": runs})
}

func (repo *Repo) checksOn(sha string, latest bool) []CheckRun {
	type check struct{ appID, name string }
	seen := map[check]bool{}
	var out []CheckRun
	for _, run := range slices.Backward(repo.CheckRuns) {
		key := check{run.AppID, run.Name}
		if run.HeadSHA != sha || (latest && seen[key]) {
			continue
		}
		seen[key] = true
		out = append(out, run)
	}
	return out
}

// Checks is what a pull request whose head is at sha shows: the newest run of each check.
func (cp *ControlPlane) Checks(tt *testing.T, repo, sha string) []CheckRun {
	tt.Helper()
	found := cp.Repository(tt, repo)
	if found == nil {
		return nil
	}
	return found.checksOn(sha, true)
}
