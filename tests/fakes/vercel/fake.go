package vercel

import (
	"cmp"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Infisical/infisical/tests/infra/fakenet"
)

// Service answers for api.vercel.com, the base URL Infisical hardcodes.
var Service = service{}

type service struct{}

func (service) Host() string { return "api.vercel.com" }

// Scope is the API token. Two tenants writing to the same project id at the same time
// are told apart by what they authenticate with.
func (service) Scope(r *http.Request) (string, bool) {
	return strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
}

func (service) New(events fakenet.Emitter) fakenet.Fake {
	a := &Account{Username: "harness", UserID: "user_harness", Projects: map[string]*Project{}, events: events}
	a.mux = a.routes()
	return a
}

func (a *Account) ServeHTTP(w http.ResponseWriter, r *http.Request) { a.mux.ServeHTTP(w, r) }

func (a *Account) routes() *http.ServeMux {
	mux := http.NewServeMux()

	// Creating a Vercel app connection calls this to check the token works, so the fake
	// answers it by existing rather than because a test registered anything.
	mux.HandleFunc("GET /v2/user", a.user)

	// What the App Connection lists for the sync form.
	mux.HandleFunc("GET /v2/teams", a.listTeams)
	mux.HandleFunc("GET /v10/projects", a.listProjects)
	mux.HandleFunc("GET /v10/projects/{project}/custom-environments", a.listCustomEnvironments)
	mux.HandleFunc("GET /v1/integrations/git-branches", a.listBranches)

	// The project routes a project-scope secret sync uses. Vercel versions each route on
	// its own, which is why create is v10, deleting by id is v9, and deleting many is v1.
	mux.HandleFunc("GET /v9/projects/{project}/env", a.list)
	mux.HandleFunc("GET /v9/projects/{project}/env/{id}", a.get)
	mux.HandleFunc("POST /v10/projects/{project}/env", a.create)
	mux.HandleFunc("PATCH /v9/projects/{project}/env/{id}", a.update)
	mux.HandleFunc("DELETE /v9/projects/{project}/env/{id}", a.remove)
	mux.HandleFunc("DELETE /v1/projects/{project}/env", a.removeMany)

	// The team routes a team-scope secret sync uses. Creates, updates and deletes each
	// take many variables in one call.
	mux.HandleFunc("GET /v1/env", a.listShared)
	mux.HandleFunc("GET /v1/env/{id}", a.getShared)
	mux.HandleFunc("POST /v1/env", a.createShared)
	mux.HandleFunc("PATCH /v1/env", a.updateShared)
	mux.HandleFunc("DELETE /v1/env", a.removeShared)

	return mux
}

// keyPattern is Vercel's rule for an environment variable name: letters, digits, and
// underscores, not starting with a digit.
var keyPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// The error Vercel answers a create with when the name breaks keyPattern. The backend
// treats this code as one that can never succeed, so it must not retry the sync.
const (
	invalidKeyCode    = "env_key_invalid_characters"
	invalidKeyMessage = "The name of your Environment Variable contains invalid characters. Only letters, digits, and underscores are allowed. Furthermore, the name should not start with a digit."
)

// Vercel never stores a sensitive value for the development environment, and never
// changes a variable between sensitive and another type in place.
const (
	sensitiveDevelopmentMessage = "Sensitive Environment Variables cannot be created in the Development Environment."
	sensitiveTypeChangeMessage  = "The type of a Sensitive Environment Variable cannot be changed, and a variable cannot be changed to Sensitive."
)

// Page sizes of GET /v1/env when the caller names none, and the most it answers.
const (
	sharedDefaultLimit = 20
	sharedMaxLimit     = 100
)

func (a *Account) user(w http.ResponseWriter, _ *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"user": map[string]any{"id": a.UserID, "username": a.Username, "name": a.Name, "email": a.Username + "@vercel.test"},
	})
}

func (a *Account) listTeams(w http.ResponseWriter, _ *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	teams := make([]Team, 0, len(a.Teams))
	teams = append(teams, a.Teams...)
	writeJSON(w, http.StatusOK, map[string]any{
		"teams":      teams,
		"pagination": map[string]any{"count": len(teams), "next": nil, "prev": nil},
	})
}

// listProjects answers the projects of the team the teamId names, the personal
// account's being those seeded without a team. search matches part of the name, and
// limit caps the page; the product asks for one page of ten, so no later page is served.
func (a *Account) listProjects(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	q := r.URL.Query()
	teamID, search := q.Get("teamId"), q.Get("search")
	limit := 20
	if n, err := strconv.Atoi(q.Get("limit")); err == nil && n > 0 {
		limit = n
	}

	ids := make([]string, 0, len(a.Projects))
	for id := range a.Projects {
		ids = append(ids, id)
	}
	slices.Sort(ids)

	out := []map[string]any{}
	matched := 0
	for _, id := range ids {
		p := a.Projects[id]
		if p.Name == "" || cmp.Or(p.TeamID, a.UserID) != teamID || !strings.Contains(p.Name, search) {
			continue
		}
		matched++
		if len(out) < limit {
			out = append(out, map[string]any{"id": id, "name": p.Name, "accountId": teamID})
		}
	}
	var next any
	if matched > len(out) {
		next = 1
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"projects":   out,
		"pagination": map[string]any{"count": len(out), "next": next, "prev": nil},
	})
}

// listCustomEnvironments addresses the project by id or name, as Vercel does.
func (a *Account) listCustomEnvironments(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	p, ok := a.projectByIDOrName(r.PathValue("project"))
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "Project not found")
		return
	}
	out := make([]map[string]any, 0, len(p.CustomEnvironments))
	for _, e := range p.CustomEnvironments {
		out = append(out, map[string]any{"id": e.ID, "slug": e.Slug, "type": cmp.Or(e.Type, "preview"), "description": e.Description})
	}
	writeJSON(w, http.StatusOK, map[string]any{"environments": out})
}

func (a *Account) listBranches(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	p, ok := a.Projects[r.URL.Query().Get("projectId")]
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "Project not found")
		return
	}
	out := make([]map[string]any, 0, len(p.Branches))
	for _, b := range p.Branches {
		out = append(out, map[string]any{"ref": b})
	}
	writeJSON(w, http.StatusOK, out)
}

// list answers the way Vercel does: an encrypted variable's value is ciphertext here,
// which is why the product reads each one again by id to get the plaintext, and a
// sensitive one has no value at all.
func (a *Account) list(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	p := a.project(r.PathValue("project"))

	out := make([]map[string]any, 0, len(p.Envs))
	for _, e := range p.Envs {
		out = append(out, envJSON(e, listedValue(e.ID, e.Type, e.Value)))
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"envs":       out,
		"pagination": map[string]any{"count": len(out), "next": nil, "prev": nil},
	})
}

func (a *Account) get(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	e, _, ok := a.find(r)
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "Environment Variable not found")
		return
	}
	writeJSON(w, http.StatusOK, envJSON(*e, decryptedValue(e.Type, e.Value)))
}

type envBody struct {
	Key                  *string  `json:"key"`
	Value                *string  `json:"value"`
	Type                 string   `json:"type"`
	Target               []string `json:"target"`
	CustomEnvironmentIDs []string `json:"customEnvironmentIds"`
	GitBranch            string   `json:"gitBranch"`
	Comment              *string  `json:"comment"`
}

// envErr is a refusal of one variable, in the shape Vercel uses both for a single create
// and for an item of a batch.
type envErr struct {
	status  int
	code    string
	message string
}

// create takes one variable or an array of them, as Vercel does. A batch accepts what it
// can and lists the rest under failed; only when nothing was accepted does it answer 400.
// With upsert=true a variable whose key, branch, and environment match an existing record
// is written into it instead of refused.
func (a *Account) create(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	projectID := r.PathValue("project")
	upsert := r.URL.Query().Get("upsert") == "true"
	now := a.tick()

	var raw json.RawMessage
	if err := json.NewDecoder(r.Body).Decode(&raw); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request body.")
		return
	}

	if len(raw) == 0 || raw[0] != '[' {
		var body envBody
		if err := json.Unmarshal(raw, &body); err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request: `key` and `value` are required.")
			return
		}
		e, refusal := a.write(projectID, body, upsert, now)
		if refusal != nil {
			writeErr(w, refusal.status, refusal.code, refusal.message)
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{"created": envJSON(e, listedValue(e.ID, e.Type, e.Value)), "failed": []any{}})
		return
	}

	var items []envBody
	if err := json.Unmarshal(raw, &items); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request body.")
		return
	}
	created, failed := []map[string]any{}, []map[string]any{}
	for _, item := range items {
		e, refusal := a.write(projectID, item, upsert, now)
		if refusal != nil {
			key := ""
			if item.Key != nil {
				key = *item.Key
			}
			failed = append(failed, map[string]any{"error": map[string]string{
				"code": refusal.code, "message": refusal.message, "envVarKey": key,
			}})
			continue
		}
		created = append(created, envJSON(e, listedValue(e.ID, e.Type, e.Value)))
	}
	writeBatch(w, http.StatusCreated, "created", created, failed)
}

// write applies one variable. An upsert behaves as Vercel's does: a record covering exactly
// the variable's environment is updated in place, and a record covering it alongside other
// environments keeps those with its old value while the variable gets a record of its own.
// An upsert writes the comment it is sent, so one sent without a comment clears it.
func (a *Account) write(projectID string, body envBody, upsert bool, now int64) (Env, *envErr) {
	if body.Key == nil || body.Value == nil {
		return Env{}, &envErr{http.StatusBadRequest, "bad_request", "Invalid request: `key` and `value` are required."}
	}
	if !keyPattern.MatchString(*body.Key) {
		return Env{}, &envErr{http.StatusBadRequest, invalidKeyCode, invalidKeyMessage}
	}
	if body.Type == "sensitive" && slices.Contains(body.Target, "development") {
		return Env{}, &envErr{http.StatusBadRequest, "bad_request", sensitiveDevelopmentMessage}
	}
	comment := ""
	if body.Comment != nil {
		comment = *body.Comment
	}

	p := a.project(projectID)
	for i := range p.Envs {
		e := &p.Envs[i]
		if e.Key != *body.Key || e.GitBranch != body.GitBranch ||
			(!overlaps(e.Target, body.Target) && !overlaps(e.CustomEnvironmentIDs, body.CustomEnvironmentIDs)) {
			continue
		}
		if !upsert {
			return Env{}, &envErr{http.StatusBadRequest, "ENV_CONFLICT",
				fmt.Sprintf("A variable with the name `%s` already exists for the given target and branch.", *body.Key)}
		}
		// Vercel's upsert never writes into a record another integration owns.
		if e.ConfigurationID != "" {
			return Env{}, &envErr{http.StatusBadRequest, "ENV_CONFLICT",
				fmt.Sprintf("A variable with the name `%s` already exists for the target %s on branch %s",
					*body.Key, strings.Join(body.Target, ","), cmp.Or(body.GitBranch, "undefined"))}
		}
		if sameSet(e.Target, body.Target) && sameSet(e.CustomEnvironmentIDs, body.CustomEnvironmentIDs) {
			e.Value, e.Type, e.Comment, e.UpdatedAt = *body.Value, body.Type, comment, now
			a.events.Publish(EnvUpdated{EnvDetail{ProjectID: projectID, EnvID: e.ID, Key: e.Key}})
			return *e, nil
		}
		e.Target = without(e.Target, body.Target)
		e.CustomEnvironmentIDs = without(e.CustomEnvironmentIDs, body.CustomEnvironmentIDs)
		e.UpdatedAt = now
		a.events.Publish(EnvUpdated{EnvDetail{ProjectID: projectID, EnvID: e.ID, Key: e.Key}})
	}

	e := Env{
		ID:                   a.newID("env"),
		Key:                  *body.Key,
		Value:                *body.Value,
		Type:                 body.Type,
		Target:               body.Target,
		CustomEnvironmentIDs: body.CustomEnvironmentIDs,
		GitBranch:            body.GitBranch,
		Comment:              comment,
		CreatedAt:            now,
		UpdatedAt:            now,
	}
	p.Envs = append(p.Envs, e)
	a.events.Publish(EnvCreated{EnvDetail{ProjectID: projectID, EnvID: e.ID, Key: e.Key}})
	return e, nil
}

// update edits one record by id. It is the one write that changes a record another
// integration owns, and like Vercel it refuses to move a record between sensitive and
// another type.
func (a *Account) update(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.tick()
	e, projectID, ok := a.find(r)
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "Environment Variable not found")
		return
	}

	var body envBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request body.")
		return
	}
	if body.Key != nil && !keyPattern.MatchString(*body.Key) {
		writeErr(w, http.StatusBadRequest, invalidKeyCode, invalidKeyMessage)
		return
	}
	if body.Type != "" && (body.Type == "sensitive") != (e.Type == "sensitive") {
		writeErr(w, http.StatusBadRequest, "bad_request", sensitiveTypeChangeMessage)
		return
	}
	if body.Key != nil {
		e.Key = *body.Key
	}
	if body.Value != nil {
		e.Value = *body.Value
	}
	if body.Type != "" {
		e.Type = body.Type
	}
	if body.Target != nil {
		e.Target = body.Target
	}
	if body.CustomEnvironmentIDs != nil {
		e.CustomEnvironmentIDs = body.CustomEnvironmentIDs
	}
	if body.GitBranch != "" {
		e.GitBranch = body.GitBranch
	}
	if body.Comment != nil {
		e.Comment = *body.Comment
	}
	e.UpdatedAt = now
	a.events.Publish(EnvUpdated{EnvDetail{ProjectID: projectID, EnvID: e.ID, Key: e.Key}})
	writeJSON(w, http.StatusOK, envJSON(*e, listedValue(e.ID, e.Type, e.Value)))
}

func (a *Account) remove(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	e, projectID, ok := a.find(r)
	if !ok {
		writeErr(w, http.StatusNotFound, "not_found", "Environment Variable not found")
		return
	}
	removed := *e
	p := a.project(projectID)
	p.Envs = slices.DeleteFunc(p.Envs, func(x Env) bool { return x.ID == removed.ID })
	a.events.Publish(EnvDeleted{EnvDetail{ProjectID: projectID, EnvID: removed.ID, Key: removed.Key}})
	writeJSON(w, http.StatusOK, envJSON(removed, listedValue(removed.ID, removed.Type, removed.Value)))
}

// removeMany deletes by id in one call. Like Vercel, it skips ids that no longer exist and
// answers 404 only when none of them did.
func (a *Account) removeMany(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	projectID := r.PathValue("project")

	var body struct {
		IDs []string `json:"ids"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.IDs) == 0 {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request: `ids` should NOT have fewer than 1 items.")
		return
	}

	p := a.project(projectID)
	removed := []Env{}
	p.Envs = slices.DeleteFunc(p.Envs, func(e Env) bool {
		if !slices.Contains(body.IDs, e.ID) {
			return false
		}
		removed = append(removed, e)
		return true
	})
	if len(removed) == 0 {
		writeErr(w, http.StatusNotFound, "not_found", "No matching environment variables found.")
		return
	}

	ids := make([]string, 0, len(removed))
	for _, e := range removed {
		ids = append(ids, e.ID)
		a.events.Publish(EnvDeleted{EnvDetail{ProjectID: projectID, EnvID: e.ID, Key: e.Key}})
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": len(ids), "ids": ids})
}

// listShared pages newest first. until excludes records created at or after its
// millisecond and exclude_ids skips records by id, which together let a caller resume
// after a page whose last records share a millisecond with the next page's first. next is
// the createdAt of the page's last record, or null on the last page.
func (a *Account) listShared(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	q := r.URL.Query()
	limit := sharedDefaultLimit
	if n, err := strconv.Atoi(q.Get("limit")); err == nil && n > 0 {
		limit = min(n, sharedMaxLimit)
	}
	var until int64
	if raw := q.Get("until"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request: query.until should be number.")
			return
		}
		until = n
	}
	excluded := map[string]bool{}
	for _, id := range strings.Split(q.Get("exclude_ids"), ",") {
		if id != "" {
			excluded[id] = true
		}
	}

	matches := []SharedEnv{}
	for i := len(a.SharedEnvs) - 1; i >= 0; i-- {
		e := a.SharedEnvs[i]
		if (until != 0 && e.CreatedAt >= until) || excluded[e.ID] {
			continue
		}
		matches = append(matches, e)
	}
	slices.SortStableFunc(matches, func(x, y SharedEnv) int { return cmp.Compare(y.CreatedAt, x.CreatedAt) })

	page := matches[:min(limit, len(matches))]
	out := make([]map[string]any, 0, len(page))
	for _, e := range page {
		out = append(out, sharedJSON(e, listedValue(e.ID, e.Type, e.Value)))
	}
	var next any
	if len(matches) > len(page) {
		next = page[len(page)-1].CreatedAt
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"data":       out,
		"pagination": map[string]any{"count": len(out), "next": next, "prev": nil},
	})
}

func (a *Account) getShared(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	i := a.sharedIndex(r.PathValue("id"))
	if i < 0 {
		writeErr(w, http.StatusNotFound, "not_found", "Shared Environment Variable not found")
		return
	}
	e := a.SharedEnvs[i]
	out := sharedJSON(e, decryptedValue(e.Type, e.Value))
	out["decrypted"] = e.Type != "sensitive"
	writeJSON(w, http.StatusOK, out)
}

type sharedCreateBody struct {
	EVs []struct {
		Key     *string `json:"key"`
		Value   *string `json:"value"`
		Comment string  `json:"comment"`
	} `json:"evs"`
	Type                         string   `json:"type"`
	Target                       []string `json:"target"`
	ProjectID                    []string `json:"projectId"`
	ApplyToAllCustomEnvironments bool     `json:"applyToAllCustomEnvironments"`
}

// createShared gives every variable of the request the same type and scope, and the
// same createdAt, as Vercel does for a batch.
func (a *Account) createShared(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.tick()

	var body sharedCreateBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.EVs) == 0 {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request: `evs` should NOT have fewer than 1 items.")
		return
	}
	if len(body.Target) == 0 && !body.ApplyToAllCustomEnvironments {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request: `target` or `applyToAllCustomEnvironments` is required.")
		return
	}
	typ := cmp.Or(body.Type, "encrypted")

	created, failed := []map[string]any{}, []map[string]any{}
	for _, item := range body.EVs {
		key := ""
		if item.Key != nil {
			key = *item.Key
		}
		fail := func(code, message string) {
			failed = append(failed, map[string]any{"error": map[string]string{"code": code, "message": message, "envVarKey": key}})
		}
		switch {
		case item.Key == nil || item.Value == nil:
			fail("bad_request", "Invalid request: `key` and `value` are required.")
			continue
		case !keyPattern.MatchString(key):
			fail(invalidKeyCode, invalidKeyMessage)
			continue
		case typ == "sensitive" && slices.Contains(body.Target, "development"):
			fail("bad_request", sensitiveDevelopmentMessage)
			continue
		}
		if c := a.sharedConflict(key, body.Target, body.ApplyToAllCustomEnvironments, ""); c != nil {
			fail("ENV_CONFLICT", fmt.Sprintf("A Shared Environment Variable with the key `%s` already exists for the given targets.", key))
			continue
		}
		e := SharedEnv{
			ID:                           a.newID("env"),
			Key:                          key,
			Value:                        *item.Value,
			Type:                         typ,
			Target:                       slices.Clone(body.Target),
			ProjectID:                    slices.Clone(body.ProjectID),
			ApplyToAllCustomEnvironments: body.ApplyToAllCustomEnvironments,
			Comment:                      item.Comment,
			CreatedAt:                    now,
			UpdatedAt:                    now,
		}
		a.SharedEnvs = append(a.SharedEnvs, e)
		a.events.Publish(SharedEnvCreated{SharedEnvDetail{EnvID: e.ID, Key: e.Key}})
		created = append(created, sharedJSON(e, listedValue(e.ID, e.Type, e.Value)))
	}
	writeBatch(w, http.StatusCreated, "created", created, failed)
}

type sharedUpdate struct {
	Key                          *string   `json:"key"`
	Value                        *string   `json:"value"`
	Type                         string    `json:"type"`
	Target                       *[]string `json:"target"`
	ProjectID                    *[]string `json:"projectId"`
	ApplyToAllCustomEnvironments *bool     `json:"applyToAllCustomEnvironments"`
	Comment                      *string   `json:"comment"`
}

// updateShared applies each update by id, in the order of the ids, and refuses one that
// would leave its record overlapping another with the same key. A variable can become
// sensitive this way but never stop being sensitive.
func (a *Account) updateShared(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.tick()

	var body struct {
		Updates map[string]sharedUpdate `json:"updates"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.Updates) == 0 {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request: `updates` should NOT have fewer than 1 properties.")
		return
	}
	ids := make([]string, 0, len(body.Updates))
	for id := range body.Updates {
		ids = append(ids, id)
	}
	slices.Sort(ids)

	updated, failed := []map[string]any{}, []map[string]any{}
	for _, id := range ids {
		u := body.Updates[id]
		fail := func(code, message string) {
			failed = append(failed, map[string]any{"id": id, "error": map[string]string{"code": code, "message": message}})
		}
		i := a.sharedIndex(id)
		if i < 0 {
			fail("id_not_found", "Shared Environment Variable not found")
			continue
		}
		next := a.SharedEnvs[i]
		if u.Type != "" && next.Type == "sensitive" && u.Type != "sensitive" {
			fail("bad_request", sensitiveTypeChangeMessage)
			continue
		}
		if u.Key != nil {
			next.Key = *u.Key
		}
		if u.Value != nil {
			next.Value = *u.Value
		}
		if u.Type != "" {
			next.Type = u.Type
		}
		if u.Target != nil {
			next.Target = slices.Clone(*u.Target)
		}
		if u.ProjectID != nil {
			next.ProjectID = slices.Clone(*u.ProjectID)
		}
		if u.ApplyToAllCustomEnvironments != nil {
			next.ApplyToAllCustomEnvironments = *u.ApplyToAllCustomEnvironments
		}
		if u.Comment != nil {
			next.Comment = *u.Comment
		}
		switch {
		case !keyPattern.MatchString(next.Key):
			fail(invalidKeyCode, invalidKeyMessage)
			continue
		case next.Type == "sensitive" && slices.Contains(next.Target, "development"):
			fail("bad_request", sensitiveDevelopmentMessage)
			continue
		case len(next.Target) == 0 && !next.ApplyToAllCustomEnvironments:
			fail("bad_request", "A Shared Environment Variable needs a target or applyToAllCustomEnvironments.")
			continue
		case a.sharedConflict(next.Key, next.Target, next.ApplyToAllCustomEnvironments, next.ID) != nil:
			fail("ENV_CONFLICT", fmt.Sprintf("A Shared Environment Variable with the key `%s` already exists for the given targets.", next.Key))
			continue
		}
		next.UpdatedAt = now
		a.SharedEnvs[i] = next
		a.events.Publish(SharedEnvUpdated{SharedEnvDetail{EnvID: next.ID, Key: next.Key}})
		updated = append(updated, sharedJSON(next, listedValue(next.ID, next.Type, next.Value)))
	}
	writeBatch(w, http.StatusOK, "updated", updated, failed)
}

// removeShared deletes by id and lists ids that do not exist under failed.
func (a *Account) removeShared(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()

	var body struct {
		IDs []string `json:"ids"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.IDs) == 0 {
		writeErr(w, http.StatusBadRequest, "bad_request", "Invalid request: `ids` should NOT have fewer than 1 items.")
		return
	}

	deleted, failed := []map[string]any{}, []map[string]any{}
	for _, id := range body.IDs {
		i := a.sharedIndex(id)
		if i < 0 {
			failed = append(failed, map[string]any{"id": id, "error": map[string]string{
				"code": "id_not_found", "message": "Shared Environment Variable not found",
			}})
			continue
		}
		e := a.SharedEnvs[i]
		a.SharedEnvs = slices.Delete(a.SharedEnvs, i, i+1)
		a.events.Publish(SharedEnvDeleted{SharedEnvDetail{EnvID: e.ID, Key: e.Key}})
		deleted = append(deleted, map[string]any{"id": e.ID, "key": e.Key})
	}
	writeBatch(w, http.StatusOK, "deleted", deleted, failed)
}

// sharedConflict is the record other than self that a shared variable with this key and
// scope would overlap: a shared target, or both applying to every custom environment.
func (a *Account) sharedConflict(key string, target []string, applyAll bool, self string) *SharedEnv {
	for i := range a.SharedEnvs {
		e := &a.SharedEnvs[i]
		if e.ID == self || e.Key != key {
			continue
		}
		if overlaps(e.Target, target) || (applyAll && e.ApplyToAllCustomEnvironments) {
			return e
		}
	}
	return nil
}

func (a *Account) sharedIndex(id string) int {
	return slices.IndexFunc(a.SharedEnvs, func(e SharedEnv) bool { return e.ID == id })
}

// Snapshot marshals under the lock, so a concurrent request cannot mutate a project
// mid-encode.
func (a *Account) Snapshot() ([]byte, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return json.Marshal(struct {
		Username   string              `json:"username"`
		UserID     string              `json:"userId"`
		Name       string              `json:"name,omitempty"`
		Teams      []Team              `json:"teams"`
		Projects   map[string]*Project `json:"projects"`
		SharedEnvs []SharedEnv         `json:"sharedEnvs"`
	}{a.Username, a.UserID, a.Name, a.Teams, a.Projects, a.SharedEnvs})
}

// Seed merges a partial account in, so a test names only what it cares about. A record
// seeded without an id, type, or createdAt gets one, as if it had been written just now.
func (a *Account) Seed(raw []byte) error {
	var in Account
	if err := json.Unmarshal(raw, &in); err != nil {
		return err
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.tick()
	if in.Username != "" {
		a.Username = in.Username
	}
	if in.UserID != "" {
		a.UserID = in.UserID
	}
	if in.Name != "" {
		a.Name = in.Name
	}
	a.Teams = append(a.Teams, in.Teams...)
	for projectID, p := range in.Projects {
		dst := a.project(projectID)
		dst.Name = cmp.Or(p.Name, dst.Name)
		dst.TeamID = cmp.Or(p.TeamID, dst.TeamID)
		dst.CustomEnvironments = append(dst.CustomEnvironments, p.CustomEnvironments...)
		dst.Branches = append(dst.Branches, p.Branches...)
		for _, e := range p.Envs {
			e.ID = cmp.Or(e.ID, a.newID("env"))
			e.Type = cmp.Or(e.Type, "encrypted")
			e.CreatedAt = cmp.Or(e.CreatedAt, now)
			e.UpdatedAt = cmp.Or(e.UpdatedAt, e.CreatedAt)
			dst.Envs = append(dst.Envs, e)
		}
	}
	for _, e := range in.SharedEnvs {
		e.ID = cmp.Or(e.ID, a.newID("env"))
		e.Type = cmp.Or(e.Type, "encrypted")
		e.CreatedAt = cmp.Or(e.CreatedAt, now)
		e.UpdatedAt = cmp.Or(e.UpdatedAt, e.CreatedAt)
		a.SharedEnvs = append(a.SharedEnvs, e)
	}
	return nil
}

// tick is the millisecond a request writes at: now, or one past the previous request's if
// that is not earlier, so a test that reads createdAt can tell two requests apart.
func (a *Account) tick() int64 {
	a.clock = max(time.Now().UnixMilli(), a.clock+1)
	return a.clock
}

func (a *Account) newID(prefix string) string {
	a.nextID++
	return fmt.Sprintf("%s_%d", prefix, a.nextID)
}

// project returns a project's variables, creating the project on first touch. The
// sync addresses a project by id, and the fake has no other way to learn it exists.
func (a *Account) project(id string) *Project {
	if p, ok := a.Projects[id]; ok {
		return p
	}
	p := &Project{Envs: []Env{}}
	a.Projects[id] = p
	return p
}

func (a *Account) projectByIDOrName(idOrName string) (*Project, bool) {
	if p, ok := a.Projects[idOrName]; ok {
		return p, true
	}
	for _, p := range a.Projects {
		if p.Name != "" && p.Name == idOrName {
			return p, true
		}
	}
	return nil, false
}

func (a *Account) find(r *http.Request) (*Env, string, bool) {
	projectID, id := r.PathValue("project"), r.PathValue("id")
	p := a.project(projectID)
	for i := range p.Envs {
		if p.Envs[i].ID == id {
			return &p.Envs[i], projectID, true
		}
	}
	return nil, projectID, false
}

// listedValue is what Vercel shows for a value outside a decrypting read.
func listedValue(id, typ, value string) string {
	switch typ {
	case "sensitive":
		return ""
	case "encrypted":
		return "encrypted:" + id
	default:
		return value
	}
}

// decryptedValue is what a read by id shows: the plaintext, except for a sensitive
// variable, whose value Vercel never returns.
func decryptedValue(typ, value string) string {
	if typ == "sensitive" {
		return ""
	}
	return value
}

func envJSON(e Env, value string) map[string]any {
	out := map[string]any{
		"id":                   e.ID,
		"key":                  e.Key,
		"value":                value,
		"type":                 e.Type,
		"target":               nonNil(e.Target),
		"customEnvironmentIds": nonNil(e.CustomEnvironmentIDs),
		"createdAt":            e.CreatedAt,
		"updatedAt":            e.UpdatedAt,
	}
	if e.GitBranch != "" {
		out["gitBranch"] = e.GitBranch
	}
	if e.Comment != "" {
		out["comment"] = e.Comment
	}
	if e.ConfigurationID != "" {
		out["configurationId"] = e.ConfigurationID
	}
	return out
}

func sharedJSON(e SharedEnv, value string) map[string]any {
	out := map[string]any{
		"id":                           e.ID,
		"key":                          e.Key,
		"type":                         e.Type,
		"target":                       nonNil(e.Target),
		"projectId":                    nonNil(e.ProjectID),
		"applyToAllCustomEnvironments": e.ApplyToAllCustomEnvironments,
		"createdAt":                    e.CreatedAt,
		"updatedAt":                    e.UpdatedAt,
	}
	if e.Type != "sensitive" {
		out["value"] = value
	}
	if e.Comment != "" {
		out["comment"] = e.Comment
	}
	return out
}

func overlaps(a, b []string) bool {
	return slices.ContainsFunc(a, func(x string) bool { return slices.Contains(b, x) })
}

func sameSet(a, b []string) bool {
	return len(a) == len(b) && !slices.ContainsFunc(a, func(x string) bool { return !slices.Contains(b, x) })
}

func without(s, remove []string) []string {
	return slices.DeleteFunc(slices.Clone(s), func(x string) bool { return slices.Contains(remove, x) })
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

// writeBatch answers a call that writes many variables: what it accepted under field and
// what it refused under failed, or 400 with the failures when it accepted nothing.
func writeBatch(w http.ResponseWriter, status int, field string, done, failed []map[string]any) {
	if len(done) == 0 && len(failed) > 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": failed[0]["error"], "failed": failed})
		return
	}
	writeJSON(w, status, map[string]any{field: done, "failed": failed})
}

// writeErr answers in Vercel's error shape, which the product reads the code and
// message from.
func writeErr(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, map[string]any{"error": map[string]string{"code": code, "message": msg}})
}
