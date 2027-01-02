// Package iacmanagementtest provides in-memory IaC stores and the contract every store must pass.
package iacmanagementtest

import (
	"context"
	"maps"
	"slices"
	"strings"
	"sync"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	"github.com/infisical/api/internal/platform/errutil"
)

// Fake holds every IaC table in memory. Stores returns store.Stores over it; Snapshot backs
// pgtx.NewInMemoryRunner so a failed use case leaves it unchanged.
type Fake struct {
	mu           sync.Mutex
	settings     map[string]models.ProjectSettingsRecord
	stacks       map[string]models.StackRecord
	variables    map[string]models.VariableRecord
	runs         map[string]models.RunRecord
	plans        map[string]store.RunPlan
	jobs         map[string]models.RunJobRecord
	logs         []store.RunLogChunk
	versions     map[string]fakeVersion
	vcs          map[string]fakeVcs
	deletedProjs map[string]bool
	seq          int
}

type fakeVersion struct {
	rec            models.StateVersionRecord
	state, summary []byte
}

type fakeVcs struct {
	rec     models.VcsConnectionRecord
	created int
}

func NewFake() *Fake {
	return &Fake{
		settings: map[string]models.ProjectSettingsRecord{}, stacks: map[string]models.StackRecord{},
		variables: map[string]models.VariableRecord{}, runs: map[string]models.RunRecord{},
		plans: map[string]store.RunPlan{}, jobs: map[string]models.RunJobRecord{}, versions: map[string]fakeVersion{},
		vcs: map[string]fakeVcs{}, deletedProjs: map[string]bool{},
	}
}

// MarkProjectDeleted makes the project's jobs unclaimable, as a project scheduled for deletion is.
func (f *Fake) MarkProjectDeleted(projectID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deletedProjs[projectID] = true
}

// Snapshot captures every table and returns a function that restores them.
func (f *Fake) Snapshot() func() {
	f.mu.Lock()
	defer f.mu.Unlock()
	settings, stacks, variables := maps.Clone(f.settings), maps.Clone(f.stacks), maps.Clone(f.variables)
	runs, plans, jobs, versions, vcs := maps.Clone(f.runs), maps.Clone(f.plans), maps.Clone(f.jobs), maps.Clone(f.versions), maps.Clone(f.vcs)
	logs := slices.Clone(f.logs)
	return func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.settings, f.stacks, f.variables, f.runs, f.plans = settings, stacks, variables, runs, plans
		f.jobs, f.versions, f.vcs, f.logs = jobs, versions, vcs, logs
	}
}

// Stores returns the store.Stores backed by f.
func (f *Fake) Stores() store.Stores {
	return store.Stores{
		ProjectSettings: fakeSettings{f}, Stacks: fakeStacks{f}, Variables: fakeVariables{f}, Runs: fakeRuns{f},
		RunJobs: fakeJobs{f}, RunLogs: fakeLogs{f}, StateVersions: fakeVersions{f}, VcsConnections: fakeVcsStore{f},
		Locks: noLocks{},
	}
}

type noLocks struct{}

func (noLocks) Lock(context.Context, string) error { return nil }

func (f *Fake) next() int {
	f.seq++
	return f.seq
}

type fakeSettings struct{ f *Fake }

func (s fakeSettings) FindByProjectID(_ context.Context, projectID string) (*models.ProjectSettings, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	for _, rec := range s.f.settings {
		if rec.ProjectID == projectID {
			return models.RestoreProjectSettings(rec), nil
		}
	}
	return nil, nil //nolint:nilnil // see store
}

func (s fakeSettings) ListByExecutors(_ context.Context, column store.ExecutorColumn, ids []string) ([]store.ExecutorAssignment, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	var out []store.ExecutorAssignment
	for _, rec := range s.f.settings {
		id := rec.GatewayID
		if column == store.ExecutorGatewayPool {
			id = rec.GatewayPoolID
		}
		if id != nil && slices.Contains(ids, *id) {
			out = append(out, store.ExecutorAssignment{ProjectID: rec.ProjectID, OrgID: rec.OrgID, ExecutorID: *id})
		}
	}
	return out, nil
}

func (s fakeSettings) Insert(_ context.Context, p *models.ProjectSettings) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec := p.Record()
	for _, other := range s.f.settings {
		if other.ProjectID == rec.ProjectID {
			return errutil.DatabaseErr("Failed to access IaC data")
		}
	}
	s.f.settings[rec.ID] = rec
	return nil
}

func (s fakeSettings) Save(_ context.Context, p *models.ProjectSettings) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec := p.Record()
	if old, ok := s.f.settings[rec.ID]; ok {
		old.GatewayID, old.GatewayPoolID = rec.GatewayID, rec.GatewayPoolID
		s.f.settings[rec.ID] = old
	}
	return nil
}

type fakeStacks struct{ f *Fake }

func (s fakeStacks) FindByID(_ context.Context, ref store.StackRef) (*models.Stack, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	if rec, ok := s.f.stacks[ref.StackID]; ok && rec.ProjectID == ref.ProjectID {
		return models.RestoreStack(rec), nil
	}
	return nil, nil //nolint:nilnil // see store
}

func (s fakeStacks) ListByProjectID(_ context.Context, projectID string) ([]*models.Stack, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	var recs []models.StackRecord
	for _, rec := range s.f.stacks {
		if rec.ProjectID == projectID {
			recs = append(recs, rec)
		}
	}
	slices.SortFunc(recs, func(a, b models.StackRecord) int {
		if c := strings.Compare(a.Name, b.Name); c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	})
	out := make([]*models.Stack, len(recs))
	for i, rec := range recs {
		out[i] = models.RestoreStack(rec)
	}
	return out, nil
}

func (s fakeStacks) CountByProjectID(_ context.Context, projectID string) (int, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	n := 0
	for _, rec := range s.f.stacks {
		if rec.ProjectID == projectID {
			n++
		}
	}
	return n, nil
}

func (s fakeStacks) put(stack *models.Stack, insert bool) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec := stack.Record()
	for id, other := range s.f.stacks {
		if id != rec.ID && other.ProjectID == rec.ProjectID && other.Name == rec.Name {
			return errutil.Conflict("This project already has a stack named '%s'", rec.Name)
		}
	}
	if old, ok := s.f.stacks[rec.ID]; ok {
		rec.CreatedAt = old.CreatedAt
	} else if !insert {
		return nil
	}
	rec.TriggerPaths = slices.Clone(rec.TriggerPaths)
	if rec.TriggerPaths == nil {
		rec.TriggerPaths = []string{}
	}
	s.f.stacks[rec.ID] = rec
	return nil
}

func (s fakeStacks) Insert(_ context.Context, stack *models.Stack) error { return s.put(stack, true) }
func (s fakeStacks) Save(_ context.Context, stack *models.Stack) error   { return s.put(stack, false) }

func (s fakeStacks) Delete(_ context.Context, stack *models.Stack) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	id := stack.ID()
	delete(s.f.stacks, id)
	for k, v := range s.f.variables {
		if v.StackID != nil && *v.StackID == id {
			delete(s.f.variables, k)
		}
	}
	for k, v := range s.f.runs {
		if v.StackID == id {
			delete(s.f.runs, k)
			delete(s.f.plans, k)
		}
	}
	for k, v := range s.f.jobs {
		if v.StackID == id {
			delete(s.f.jobs, k)
			s.f.logs = slices.DeleteFunc(s.f.logs, func(c store.RunLogChunk) bool { return c.JobID == k })
		}
	}
	for k, v := range s.f.versions {
		if v.rec.StackID == id {
			delete(s.f.versions, k)
		}
	}
	return nil
}

type fakeVariables struct{ f *Fake }

func inScope(rec models.VariableRecord, scope store.VariableScope) bool {
	if rec.ProjectID != scope.ProjectID {
		return false
	}
	if scope.StackID == nil {
		return rec.StackID == nil
	}
	return rec.StackID != nil && *rec.StackID == *scope.StackID
}

func (s fakeVariables) list(match func(models.VariableRecord) bool) []*models.Variable {
	var recs []models.VariableRecord
	for _, rec := range s.f.variables {
		if match(rec) {
			recs = append(recs, rec)
		}
	}
	slices.SortFunc(recs, func(a, b models.VariableRecord) int {
		if c := strings.Compare(string(a.Category), string(b.Category)); c != 0 {
			return c
		}
		return strings.Compare(a.Key, b.Key)
	})
	out := make([]*models.Variable, len(recs))
	for i, rec := range recs {
		out[i] = models.RestoreVariable(rec)
	}
	return out
}

func (s fakeVariables) ListByScope(_ context.Context, scope store.VariableScope) ([]*models.Variable, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.list(func(r models.VariableRecord) bool { return inScope(r, scope) }), nil
}

func (s fakeVariables) ListForStack(_ context.Context, ref store.StackRef) ([]*models.Variable, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return s.list(func(r models.VariableRecord) bool {
		return r.ProjectID == ref.ProjectID && (r.StackID == nil || *r.StackID == ref.StackID)
	}), nil
}

func (s fakeVariables) FindByID(_ context.Context, scope store.VariableScope, id string) (*models.Variable, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	if rec, ok := s.f.variables[id]; ok && inScope(rec, scope) {
		return models.RestoreVariable(rec), nil
	}
	return nil, nil //nolint:nilnil // see store
}

func (s fakeVariables) CountByScope(_ context.Context, scope store.VariableScope) (int, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return len(s.list(func(r models.VariableRecord) bool { return inScope(r, scope) })), nil
}

func (s fakeVariables) TotalValueBytesByScope(_ context.Context, scope store.VariableScope, exceptID string) (int, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	total := 0
	for id, rec := range s.f.variables {
		if inScope(rec, scope) && id != exceptID {
			total += len(rec.EncryptedValue)
		}
	}
	return total, nil
}

func (s fakeVariables) put(v *models.Variable, insert bool) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	rec := v.Record()
	scope := store.VariableScope{ProjectID: rec.ProjectID, StackID: rec.StackID}
	for id, other := range s.f.variables {
		if id != rec.ID && inScope(other, scope) && other.Key == rec.Key && other.Category == rec.Category {
			owner, kind := "project", "an environment"
			if rec.StackID != nil {
				owner = "stack"
			}
			if rec.Category == models.VariableCategoryTerraform {
				kind = "a Terraform"
			}
			return errutil.Conflict("This %s already has %s variable named '%s'", owner, kind, rec.Key)
		}
	}
	if _, ok := s.f.variables[rec.ID]; !ok && !insert {
		return nil
	}
	rec.EncryptedValue = slices.Clone(rec.EncryptedValue)
	s.f.variables[rec.ID] = rec
	return nil
}

func (s fakeVariables) Insert(_ context.Context, v *models.Variable) error { return s.put(v, true) }
func (s fakeVariables) Save(_ context.Context, v *models.Variable) error   { return s.put(v, false) }

func (s fakeVariables) Delete(_ context.Context, v *models.Variable) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	delete(s.f.variables, v.ID())
	return nil
}

type fakeVcsStore struct{ f *Fake }

func (s fakeVcsStore) FindByProjectID(_ context.Context, projectID string) (*models.VcsConnection, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	for _, c := range s.f.vcs {
		if c.rec.ProjectID == projectID {
			return models.RestoreVcsConnection(c.rec), nil
		}
	}
	return nil, nil //nolint:nilnil // see store
}

func (s fakeVcsStore) byRepository(repository string) []fakeVcs {
	var out []fakeVcs
	for _, c := range s.f.vcs {
		if strings.EqualFold(c.rec.Repository, repository) {
			out = append(out, c)
		}
	}
	slices.SortFunc(out, func(a, b fakeVcs) int { return a.created - b.created })
	return out
}

func (s fakeVcsStore) FindByRepository(_ context.Context, repository string) ([]*models.VcsConnection, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	matches := s.byRepository(repository)
	if len(matches) > store.MaxProjectsPerRepository {
		matches = matches[:store.MaxProjectsPerRepository]
	}
	out := make([]*models.VcsConnection, len(matches))
	for i, c := range matches {
		out[i] = models.RestoreVcsConnection(c.rec)
	}
	return out, nil
}

func (s fakeVcsStore) CountByRepository(_ context.Context, repository string) (int, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	return len(s.byRepository(repository)), nil
}

func (s fakeVcsStore) Insert(_ context.Context, c *models.VcsConnection) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	s.f.vcs[c.ID()] = fakeVcs{rec: c.Record(), created: s.f.next()}
	return nil
}

func (s fakeVcsStore) Save(_ context.Context, c *models.VcsConnection) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	if old, ok := s.f.vcs[c.ID()]; ok {
		rec := c.Record()
		old.rec.VcsSettings = rec.VcsSettings
		s.f.vcs[c.ID()] = old
	}
	return nil
}

func (s fakeVcsStore) Delete(_ context.Context, c *models.VcsConnection) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	delete(s.f.vcs, c.ID())
	return nil
}
