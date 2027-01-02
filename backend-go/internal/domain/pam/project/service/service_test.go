package service_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/keystore"

	"github.com/infisical/api/internal/domain/pam/project/models"
	"github.com/infisical/api/internal/domain/pam/project/service"
	pamprojecttest "github.com/infisical/api/internal/domain/pam/project/testing"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeProjects struct {
	store *pamprojecttest.FakeStore
	err   error
	in    []projectmodels.NewInput
}

func (p *fakeProjects) InsertProject(_ context.Context, _ *pgtx.Tx, in projectmodels.NewInput) (*projectmodels.Project, error) {
	if p.err != nil {
		return nil, p.err
	}
	p.in = append(p.in, in)
	project := projectmodels.New(in, time.Now())
	p.store.SetProject(in.OrgID, project.ID())
	return project, nil
}

type fakeCache struct{ items map[string]string }

func (c *fakeCache) LookupItem(_ context.Context, key string) (string, bool, error) {
	v, ok := c.items[key]
	return v, ok, nil
}

func (c *fakeCache) SetItemWithExpiry(_ context.Context, key string, _ time.Duration, value string) error {
	c.items[key] = value
	return nil
}

type fakeMeter struct{ orgs []uuid.UUID }

func (m *fakeMeter) PamIdentitiesChanged(_ context.Context, orgID uuid.UUID) {
	m.orgs = append(m.orgs, orgID)
}

type env struct {
	store    *pamprojecttest.FakeStore
	projects *fakeProjects
	cache    *fakeCache
	meter    *fakeMeter
	svc      *service.Service
}

func newEnv() *env {
	st := pamprojecttest.NewFakeStore()
	e := &env{store: st, projects: &fakeProjects{store: st}, cache: &fakeCache{items: map[string]string{}}, meter: &fakeMeter{}}
	e.svc = service.New(&service.Deps{
		Tx:       pgtx.NewInMemoryRunner(service.Stores{Bootstrap: st}, st.Snapshot),
		Projects: e.projects, Cache: e.cache, Meter: e.meter,
	})
	return e
}

func TestResolve_BootstrapsOnceWithOrgAdminsAndTemplates(t *testing.T) {
	e := newEnv()
	orgID, _ := e.store.NewOrgWithAdmins(t)

	id, err := e.svc.Resolve(t.Context(), orgID)
	if err != nil || id == "" {
		t.Fatalf("Resolve = %q, %v", id, err)
	}
	in := e.projects.in[0]
	if in.Name != "Privileged Access Manager" || in.Type != projectmodels.TypePAM || len(in.Slug) < 5 || in.Slug[:4] != "pam-" {
		t.Fatalf("project input = %+v", in)
	}
	if e.store.SeededAdminCount(t, id) != 3 || e.store.TemplateCount(t, id) != 16 {
		t.Fatalf("seeded admins/templates = %d/%d", e.store.SeededAdminCount(t, id), e.store.TemplateCount(t, id))
	}
	if len(e.meter.orgs) != 1 || e.meter.orgs[0] != orgID {
		t.Fatalf("meter = %v", e.meter.orgs)
	}

	again, err := e.svc.Resolve(t.Context(), orgID)
	if err != nil || again != id || len(e.projects.in) != 1 || len(e.meter.orgs) != 1 {
		t.Fatalf("second Resolve = %q, %v (inserts %d)", again, err, len(e.projects.in))
	}
}

func TestResolve_ReturnsExistingProjectWithoutSeeding(t *testing.T) {
	e := newEnv()
	orgID := uuid.New()
	e.store.SetProject(orgID, "existing")
	id, err := e.svc.Resolve(t.Context(), orgID)
	if err != nil || id != "existing" || len(e.projects.in) != 0 || len(e.meter.orgs) != 0 {
		t.Fatalf("Resolve = %q, %v", id, err)
	}
}

func TestResolve_FailedBootstrapLeavesNothing(t *testing.T) {
	e := newEnv()
	orgID, _ := e.store.NewOrgWithAdmins(t)
	e.projects.err = errors.New("insert failed")
	if _, err := e.svc.Resolve(t.Context(), orgID); err == nil {
		t.Fatal("expected error")
	}
	if id, _ := e.svc.FindDefaultProjectID(t.Context(), orgID); id != "" || len(e.cache.items) != 0 || len(e.meter.orgs) != 0 {
		t.Fatalf("state changed: project %q cache %v meter %v", id, e.cache.items, e.meter.orgs)
	}
}

func TestResolve_SharesTheTSCacheEncoding(t *testing.T) {
	e := newEnv()
	orgID := uuid.New()
	key := keystore.PrefixPamDefaultProject(orgID.String())

	id, err := e.svc.Resolve(t.Context(), orgID)
	if err != nil {
		t.Fatal(err)
	}
	if got := e.cache.items[key]; got != `"`+id+`"` {
		t.Fatalf("cached %q, want the JSON string of %q", got, id)
	}

	e.cache.items[key] = `"cached-by-ts"`
	if got, _ := e.svc.Resolve(t.Context(), orgID); got != "cached-by-ts" {
		t.Fatalf("Resolve() = %q, want the cached TS value", got)
	}

	e.cache.items[key] = "not json"
	if got, _ := e.svc.Resolve(t.Context(), orgID); got != id {
		t.Fatalf("Resolve() = %q, want %q from the store after an unreadable cache entry", got, id)
	}
}

func TestDefaultTemplates(t *testing.T) {
	templates := models.DefaultTemplates()
	byType := map[string]models.Template{}
	for _, tpl := range templates {
		byType[tpl.Type] = tpl
	}
	if len(templates) != 16 || templates[0].Name != "ssh" || templates[15].Name != "clickhouse" {
		t.Fatalf("templates = %+v", templates)
	}
	if byType["windows"].Settings.SessionLogMaskingBuiltInDetection || !byType["mysql"].Settings.SessionLogMaskingBuiltInDetection {
		t.Fatal("session log masking defaults")
	}
	if byType["postgres"].Policies == nil || byType["mysql"].Policies != nil {
		t.Fatal("output masking defaults")
	}
}
