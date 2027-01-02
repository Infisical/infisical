package service_test

import (
	"context"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/service"
	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/store"
	secretimporttest "github.com/infisical/api/internal/domain/secretsmanager/secretimport/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const projectID = "project-1"

type world struct {
	envs    map[string]*service.Environment
	folders map[string]*service.Folder
	denied  map[service.Action]bool
	policy  *service.Policy
	max     int
	events  []service.ImportModified
	synced  int

	hiddenKeys map[string]bool
	secrets    map[uuid.UUID][]service.SharedSecret
	grants     map[uuid.UUID]bool
	sharing    bool
	plan       bool
	orgs       map[string]uuid.UUID
	sizeKey    string
	reported   int
	charged    int
}

func (w *world) ProjectAbility(context.Context, *auth.Identity, string) (service.Ability, error) {
	return w, nil
}
func (w *world) Can(a service.Action, _, _ string) bool { return !w.denied[a] }
func (w *world) CanDescribeSecrets(_, _ string) bool    { return !w.denied["describe"] }
func (w *world) FindBySlug(_ context.Context, _, slug string) (*service.Environment, error) {
	return w.envs[slug], nil
}
func (w *world) FindByID(_ context.Context, id uuid.UUID) (*service.Environment, error) {
	for _, e := range w.envs {
		if e.ID == id {
			return e, nil
		}
	}
	return nil, nil
}
func (w *world) FindByPath(_ context.Context, _, env, path string) (*service.Folder, error) {
	return w.folders[env+path], nil
}
func (w *world) AssertWritable(context.Context, string) error { return nil }
func (w *world) ImportCapacity(context.Context, uuid.UUID) (service.Capacity, error) {
	return w, nil
}
func (w *world) AssertWithin(used, adding int, describe func(int) string) error {
	if used+adding > w.max {
		return errutil.BadRequest("%s", describe(w.max))
	}
	return nil
}
func (w *world) ImportModified(_ context.Context, _ *pgtx.Tx, ev service.ImportModified) error {
	w.events = append(w.events, ev)
	return nil
}
func (w *world) FolderDeleted(context.Context, *pgtx.Tx, service.FolderDeleted) error { return nil }
func (w *world) InvalidateSecrets(context.Context, string) error                      { return nil }
func (w *world) SyncSecrets(context.Context, service.SyncRequest) error               { w.synced++; return nil }
func (w *world) LockForUpdate(context.Context, []uuid.UUID) error                     { return nil }
func (w *world) PathOf(context.Context, string, uuid.UUID) (string, bool, error) {
	return "/app", true, nil
}
func (w *world) DeleteAt(context.Context, string, string, string) (*uuid.UUID, error) {
	return nil, nil
}
func (w *world) SecretChangePolicy(context.Context, string, string, string) (*service.Policy, error) {
	return w.policy, nil
}

type fixture struct {
	svc   *service.Service
	store *secretimporttest.FakeStore
	w     *world
}

func setup(t *testing.T) *fixture {
	dev := &service.Environment{ID: uuid.New(), ProjectID: projectID, Name: "Development", Slug: "dev"}
	prod := &service.Environment{ID: uuid.New(), ProjectID: projectID, Name: "Production", Slug: "prod"}
	w := &world{
		envs:    map[string]*service.Environment{"dev": dev, "prod": prod},
		folders: map[string]*service.Folder{},
		denied:  map[service.Action]bool{},
		max:     10,

		hiddenKeys: map[string]bool{},
		secrets:    map[uuid.UUID][]service.SharedSecret{},
		grants:     map[uuid.UUID]bool{},
	}
	for _, f := range []struct {
		env  *service.Environment
		path string
	}{{dev, "/app"}, {prod, "/"}, {prod, "/shared"}, {dev, "/other"}} {
		w.folders[f.env.Slug+f.path] = &service.Folder{ID: uuid.New(), Environment: *f.env, Path: f.path}
	}
	fake := secretimporttest.NewFakeStore()
	for _, e := range w.envs {
		fake.AddSource(store.SourceEnv{ID: e.ID, Slug: e.Slug, Name: e.Name, ProjectID: projectID})
	}
	svc := service.New(context.Background(), slog.Default(), &service.Deps{
		Imports: fake, Tx: pgtx.NewInMemoryRunner(service.Stores{Imports: fake, Folders: w, Policies: w}, fake.Snapshot),
		Permission: w, Environments: w, Folders: folderLookup{w}, Projects: w, Limits: w, Events: w, Caches: w, Syncs: w,
		SourceFolders: w, Secrets: w, Ciphers: w, CrossProject: w, ReadLimits: w,
	})
	return &fixture{svc: svc, store: fake, w: w}
}

type folderLookup struct{ *world }

func (f folderLookup) FindByID(_ context.Context, id uuid.UUID) (*service.Folder, error) {
	for _, folder := range f.folders {
		if folder.ID == id {
			return folder, nil
		}
	}
	return nil, nil
}

var actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}

func (f *fixture) create(t *testing.T, path string) *service.Detailed {
	t.Helper()
	res, err := f.svc.Create(t.Context(), actor, service.CreateInput{
		ProjectID: projectID, Environment: "dev", Path: "/app", SourceEnvironment: "prod", SourcePath: path,
	})
	require.NoError(t, err)
	return res
}

func (f *fixture) paths(t *testing.T) []string {
	t.Helper()
	listed, err := f.svc.List(t.Context(), actor, service.ListInput{ProjectID: projectID, Environment: "dev", Path: "/app"})
	require.NoError(t, err)
	out := []string{}
	for _, l := range listed {
		out = append(out, l.Import.ImportPath())
	}
	return out
}

func status(t *testing.T, err error) int {
	t.Helper()
	var e *errutil.Error
	require.ErrorAs(t, err, &e)
	return e.Status
}

func TestCreate_PlacesImportsInOrderAndSyncs(t *testing.T) {
	f := setup(t)
	first := f.create(t, "/")
	second := f.create(t, "/shared")
	require.Equal(t, 1, first.Import.Position())
	require.Equal(t, 2, second.Import.Position())
	require.Equal(t, "prod", second.Source.Slug)
	require.Equal(t, []string{"/", "/shared"}, f.paths(t))
	require.Len(t, f.w.events, 2)
	require.Equal(t, 2, f.w.synced)
}

func TestCreate_RejectionsLeaveImportsUnchanged(t *testing.T) {
	f := setup(t)
	f.create(t, "/")
	cases := map[string]struct {
		in     service.CreateInput
		before func()
		status int
	}{
		"duplicate":      {in: service.CreateInput{SourceEnvironment: "prod", SourcePath: "/"}, status: http.StatusConflict},
		"same folder":    {in: service.CreateInput{SourceEnvironment: "dev", SourcePath: "/app"}, status: http.StatusBadRequest},
		"missing env":    {in: service.CreateInput{SourceEnvironment: "staging", SourcePath: "/"}, status: http.StatusNotFound},
		"missing folder": {in: service.CreateInput{Path: "/nope", SourceEnvironment: "prod", SourcePath: "/shared"}, status: http.StatusNotFound},
		"limit":          {in: service.CreateInput{SourceEnvironment: "prod", SourcePath: "/shared"}, before: func() { f.w.max = 1 }, status: http.StatusBadRequest},
		"policy":         {in: service.CreateInput{SourceEnvironment: "prod", SourcePath: "/shared"}, before: func() { f.w.policy = &service.Policy{Name: "p", EnforceOnSecretImports: true} }, status: http.StatusBadRequest},
		"forbidden":      {in: service.CreateInput{SourceEnvironment: "prod", SourcePath: "/shared"}, before: func() { f.w.denied[service.ActionCreate] = true }, status: http.StatusForbidden},
		"describe":       {in: service.CreateInput{SourceEnvironment: "prod", SourcePath: "/shared"}, before: func() { f.w.denied["describe"] = true }, status: http.StatusForbidden},
		"replication":    {in: service.CreateInput{SourceEnvironment: "prod", SourcePath: "/shared", IsReplication: true}, status: http.StatusNotImplemented},
		"cross project":  {in: service.CreateInput{SourceProjectID: otherProjectID, SourceEnvironment: "prod", SourcePath: "/shared"}, status: http.StatusForbidden},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			f.w.max, f.w.policy, f.w.denied = 10, nil, map[service.Action]bool{}
			if c.before != nil {
				c.before()
			}
			in := c.in
			in.ProjectID, in.Environment = projectID, "dev"
			if in.Path == "" {
				in.Path = "/app"
			}
			_, err := f.svc.Create(t.Context(), actor, in)
			require.Equal(t, c.status, status(t, err))
			f.w.max, f.w.policy, f.w.denied = 10, nil, map[service.Action]bool{}
			require.Equal(t, []string{"/"}, f.paths(t))
		})
	}
}

func TestCreate_RefusesCyclicImport(t *testing.T) {
	f := setup(t)
	f.create(t, "/shared")
	_, err := f.svc.Create(t.Context(), actor, service.CreateInput{
		ProjectID: projectID, Environment: "prod", Path: "/shared", SourceEnvironment: "dev", SourcePath: "/app",
	})
	require.Equal(t, http.StatusBadRequest, status(t, err))
}

func TestUpdate_MovesAndRepoints(t *testing.T) {
	f := setup(t)
	a := f.create(t, "/")
	f.create(t, "/shared")
	pos, path := 2, "/other"
	env := "dev"
	res, err := f.svc.Update(t.Context(), actor, service.UpdateInput{
		ID: a.Import.ID(), ProjectID: projectID, Environment: "dev", Path: "/app",
		SourceEnvironment: &env, SourcePath: &path, Position: &pos,
	})
	require.NoError(t, err)
	require.Equal(t, 2, res.Import.Position())
	require.Equal(t, []string{"/shared", "/other"}, f.paths(t))
}

func TestUpdate_RejectionsLeaveImportsUnchanged(t *testing.T) {
	f := setup(t)
	a := f.create(t, "/")
	f.create(t, "/shared")
	dup := "/shared"
	_, err := f.svc.Update(t.Context(), actor, service.UpdateInput{ID: a.Import.ID(), ProjectID: projectID, Environment: "dev", Path: "/app", SourcePath: &dup})
	require.Equal(t, http.StatusConflict, status(t, err))
	_, err = f.svc.Update(t.Context(), actor, service.UpdateInput{ID: uuid.New(), ProjectID: projectID, Environment: "dev", Path: "/app"})
	require.Equal(t, http.StatusBadRequest, status(t, err))
	f.w.denied[service.ActionEdit] = true
	_, err = f.svc.Update(t.Context(), actor, service.UpdateInput{ID: a.Import.ID(), ProjectID: projectID, Environment: "dev", Path: "/app"})
	require.Equal(t, http.StatusForbidden, status(t, err))
	f.w.denied = map[service.Action]bool{}
	require.Equal(t, []string{"/", "/shared"}, f.paths(t))
}

func TestDelete_ClosesTheGap(t *testing.T) {
	f := setup(t)
	a := f.create(t, "/")
	f.create(t, "/shared")
	_, err := f.svc.Delete(t.Context(), actor, service.DeleteInput{ID: uuid.New(), ProjectID: projectID, Environment: "dev", Path: "/app"})
	require.Equal(t, http.StatusNotFound, status(t, err))
	require.Equal(t, []string{"/", "/shared"}, f.paths(t))

	res, err := f.svc.Delete(t.Context(), actor, service.DeleteInput{ID: a.Import.ID(), ProjectID: projectID, Environment: "dev", Path: "/app"})
	require.NoError(t, err)
	require.Equal(t, "prod", res.Source.Slug)
	listed, err := f.svc.List(t.Context(), actor, service.ListInput{ProjectID: projectID, Environment: "dev", Path: "/app"})
	require.NoError(t, err)
	require.Len(t, listed, 1)
	require.Equal(t, 1, listed[0].Import.Position())
}

func TestGet(t *testing.T) {
	f := setup(t)
	a := f.create(t, "/")
	got, err := f.svc.Get(t.Context(), actor, a.Import.ID())
	require.NoError(t, err)
	require.Equal(t, "/app", got.Folder.Path)
	require.Equal(t, "dev", got.Folder.Environment.Slug)
	_, err = f.svc.Get(t.Context(), actor, uuid.New())
	require.Equal(t, http.StatusNotFound, status(t, err))
	f.w.denied[service.ActionRead] = true
	_, err = f.svc.Get(t.Context(), actor, a.Import.ID())
	require.Equal(t, http.StatusForbidden, status(t, err))
}
