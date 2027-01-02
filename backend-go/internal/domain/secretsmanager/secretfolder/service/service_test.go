package service_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/service"
	foldertest "github.com/infisical/api/internal/domain/secretsmanager/secretfolder/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const projectID = "project-1"

type world struct {
	denied      map[service.Action]bool
	envs        []*service.Environment
	maxFolders  *int
	openCRs     map[uuid.UUID]bool
	holding     map[uuid.UUID]bool
	events      []service.FolderModified
	invalidated int
}

type ability struct{ w *world }

func (a ability) Can(action service.Action, _, _ string) bool      { return !a.w.denied[action] }
func (a ability) DeniedByRule(service.Action, string, string) bool { return false }
func (a ability) CanReadChangeRequests() bool                      { return true }

func (w *world) ProjectAbility(_ context.Context, _ *auth.Identity, project string) (service.Ability, error) {
	if project != projectID {
		return nil, errutil.Forbidden("not a member")
	}
	return ability{w}, nil
}

func (w *world) FindBySlug(_ context.Context, project, slug string) (*service.Environment, error) {
	for _, e := range w.envs {
		if e.ProjectID == project && e.Slug == slug {
			return e, nil
		}
	}
	return nil, nil
}

func (w *world) FindByID(_ context.Context, id uuid.UUID) (*service.Environment, error) {
	for _, e := range w.envs {
		if e.ID == id {
			return e, nil
		}
	}
	return nil, nil
}

type capacity struct{ max *int }

func (c capacity) AssertWithin(used, adding int, describe func(int) string) error {
	if c.max != nil && used+adding > *c.max {
		return errutil.BadRequest("%s", describe(*c.max))
	}
	return nil
}

func (w *world) FolderCapacity(context.Context, uuid.UUID) (service.Capacity, error) {
	return capacity{w.maxFolders}, nil
}

func (w *world) CommitActor(_ context.Context, actor *auth.Identity) (models.CommitActor, error) {
	return models.CommitActor{Type: string(actor.Actor), ID: actor.ActorID.String(), Name: "tester"}, nil
}

func (w *world) FoldersModified(_ context.Context, _ *pgtx.Tx, events []service.FolderModified) error {
	w.events = append(w.events, events...)
	return nil
}

func (w *world) InvalidateSecrets(context.Context, string) error      { w.invalidated++; return nil }
func (w *world) InvalidateFolderGrants(context.Context, string) error { return nil }

func (w *world) FolderIDsWithOpenChangeRequests(_ context.Context, ids []uuid.UUID) ([]uuid.UUID, error) {
	var out []uuid.UUID
	for _, id := range ids {
		if w.openCRs[id] {
			out = append(out, id)
		}
	}
	return out, nil
}

func (w *world) HoldsSecrets(_ context.Context, id uuid.UUID) (bool, error) {
	return w.holding[id], nil
}

type fixture struct {
	svc   *service.Service
	store *foldertest.FakeStore
	world *world
	env   *service.Environment
	root  *models.Folder
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	fake := foldertest.NewFakeStore()
	env := &service.Environment{ID: uuid.New(), ProjectID: projectID, Name: "Development", Slug: "dev"}
	w := &world{denied: map[service.Action]bool{}, envs: []*service.Environment{env}, openCRs: map[uuid.UUID]bool{}, holding: map[uuid.UUID]bool{}}
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Folders: fake, Tx: pgtx.NewInMemoryRunner(service.Stores{Folders: fake, Guards: w}, fake.Snapshot),
		Permission: w, Environments: w, Limits: w, Actors: w, Events: w, Caches: w,
	})
	return &fixture{svc: svc, store: fake, world: w, env: env, root: fake.AddRoot(env.ID)}
}

var actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}

func (f *fixture) create(t *testing.T, path, name string) *models.Folder {
	t.Helper()
	res, err := f.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: projectID, Environment: "dev", Path: path, Name: name})
	if err != nil {
		t.Fatalf("create %s/%s: %v", path, name, err)
	}
	return res.Folder
}

func (f *fixture) paths(t *testing.T) []string {
	t.Helper()
	all, _ := f.store.ListByEnv(t.Context(), f.env.ID)
	tree := models.NewTree(all)
	out := []string{}
	for _, l := range tree.Subtree(f.root.ID(), false) {
		out = append(out, l.Path)
	}
	return out
}

// rejects asserts err has the status and message, and that the folders are unchanged.
func (f *fixture) rejects(t *testing.T, before []string, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) {
		t.Fatalf("err = %v, want %d %q", err, status, message)
	}
	if e.Status != status || (message != "" && e.Message != message) {
		t.Fatalf("err = %d %q, want %d %q", e.Status, e.Message, status, message)
	}
	if after := f.paths(t); !reflect.DeepEqual(before, after) {
		t.Fatalf("folders changed: %v -> %v", before, after)
	}
}

func TestCreateMakesMissingParents(t *testing.T) {
	f := newFixture(t)
	res, err := f.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: projectID, Environment: "dev", Path: "/a/b", Name: "c"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Path != "/a/b/c" || res.Folder.Name() != "c" {
		t.Fatalf("created %q %q", res.Path, res.Folder.Name())
	}
	if got := f.paths(t); !reflect.DeepEqual(got, []string{"/", "/a", "/a/b", "/a/b/c"}) {
		t.Fatalf("paths = %v", got)
	}
	var eventPaths []string
	for _, e := range f.world.events {
		eventPaths = append(eventPaths, e.SecretPath)
	}
	if !reflect.DeepEqual(eventPaths, []string{"/a", "/a/b", "/a/b/c"}) {
		t.Fatalf("events = %v", eventPaths)
	}
	if f.world.invalidated != 1 {
		t.Fatalf("invalidated %d times", f.world.invalidated)
	}
}

func TestCreateRejections(t *testing.T) {
	f := newFixture(t)
	f.create(t, "/", "existing")
	before := f.paths(t)

	f.world.denied[service.ActionCreate] = true
	// Permission is checked before the environment lookup.
	_, err := f.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: projectID, Environment: "missing", Path: "/", Name: "x"})
	f.rejects(t, before, err, 403, "")
	f.world.denied[service.ActionCreate] = false

	_, err = f.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: projectID, Environment: "missing", Path: "/", Name: "x"})
	f.rejects(t, before, err, 404, "Environment with slug 'missing' in project with ID 'project-1' not found")

	_, err = f.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: projectID, Environment: "dev", Path: "/", Name: "existing"})
	f.rejects(t, before, err, 400, "")

	_, err = f.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: projectID, Environment: "dev", Path: "/", Name: "bad name"})
	f.rejects(t, before, err, 400, "")
}

func TestCreateRespectsFolderCapacity(t *testing.T) {
	f := newFixture(t)
	limit := 2 // the root does not count
	f.world.maxFolders = &limit
	f.create(t, "/", "one")
	before := f.paths(t)

	_, err := f.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: projectID, Environment: "dev", Path: "/x", Name: "y"})
	f.rejects(t, before, err, 400, "Creating 2 folders would take environment 'dev' past the maximum of 2 folders. Delete folders you no longer use before creating more.")

	f.create(t, "/", "two")
	before = f.paths(t)
	_, err = f.svc.Create(t.Context(), actor, service.CreateInput{ProjectID: projectID, Environment: "dev", Path: "/", Name: "three"})
	f.rejects(t, before, err, 400, "Environment 'dev' already has the maximum of 2 folders. Delete folders you no longer use before creating another.")
}

func TestUpdateRenames(t *testing.T) {
	f := newFixture(t)
	a := f.create(t, "/", "a")
	f.create(t, "/a", "child")
	f.world.events = nil

	desc := "renamed"
	res, err := f.svc.Update(t.Context(), actor, service.UpdateInput{ProjectID: projectID, Environment: "dev", Path: "/", IDOrName: a.ID().String(), Name: "b", Description: &desc})
	if err != nil {
		t.Fatal(err)
	}
	if res.OldName != "a" || res.Path != "/b" || *res.Folder.Description() != "renamed" {
		t.Fatalf("updated = %+v", res)
	}
	if got := f.paths(t); !reflect.DeepEqual(got, []string{"/", "/b", "/b/child"}) {
		t.Fatalf("paths = %v", got)
	}
	if len(f.world.events) != 1 || f.world.events[0].PreviousSecretPath != "/a" || f.world.events[0].SecretPath != "/b" {
		t.Fatalf("events = %+v", f.world.events)
	}

	// Older CLIs address the folder by name.
	if _, err := f.svc.Update(t.Context(), actor, service.UpdateInput{ProjectID: projectID, Environment: "dev", Path: "/", IDOrName: "b", Name: "c"}); err != nil {
		t.Fatal(err)
	}
}

func TestUpdateRejections(t *testing.T) {
	f := newFixture(t)
	a := f.create(t, "/", "a")
	f.create(t, "/", "taken")
	before := f.paths(t)
	in := service.UpdateInput{ProjectID: projectID, Environment: "dev", Path: "/", IDOrName: a.ID().String(), Name: "taken"}

	_, err := f.svc.Update(t.Context(), actor, in)
	f.rejects(t, before, err, 400, "Folder with specified name already exists")

	missing := in
	missing.IDOrName, missing.Name = uuid.NewString(), "new"
	_, err = f.svc.Update(t.Context(), actor, missing)
	f.rejects(t, before, err, 404, fmt.Sprintf("Folder with ID '%s' not found", missing.IDOrName))

	noParent := in
	noParent.Path, noParent.Name = "/nope", "new"
	_, err = f.svc.Update(t.Context(), actor, noParent)
	f.rejects(t, before, err, 404, "Folder with path '/nope' in environment with slug 'dev' not found")

	f.world.openCRs[a.ID()] = true
	rename := in
	rename.Name = "new"
	_, err = f.svc.Update(t.Context(), actor, rename)
	f.rejects(t, before, err, 400, "")

	f.world.denied[service.ActionEdit] = true
	_, err = f.svc.Update(t.Context(), actor, rename)
	f.rejects(t, before, err, 403, "")
}

func TestDelete(t *testing.T) {
	f := newFixture(t)
	a := f.create(t, "/", "a")
	f.create(t, "/a", "child")
	before := f.paths(t)
	in := service.DeleteInput{ProjectID: projectID, Environment: "dev", Path: "/", IDOrName: a.ID().String()}

	_, err := f.svc.Delete(t.Context(), actor, in)
	f.rejects(t, before, err, 400, `Cannot delete folder "a" because it contains resources. Use forceDelete=true to delete it forcefully.`)

	f.world.denied[service.ActionDelete] = true
	_, err = f.svc.Delete(t.Context(), actor, in)
	f.rejects(t, before, err, 403, "")
	f.world.denied[service.ActionDelete] = false

	_, err = f.svc.Delete(t.Context(), actor, service.DeleteInput{ProjectID: projectID, Environment: "prod", Path: "/", IDOrName: "a"})
	f.rejects(t, before, err, 404, "Environment with slug 'prod' not found")

	in.Force = true
	deleted, err := f.svc.Delete(t.Context(), actor, in)
	if err != nil {
		t.Fatal(err)
	}
	if deleted.ID() != a.ID() {
		t.Fatalf("deleted %s", deleted.ID())
	}
	if got := f.paths(t); !reflect.DeepEqual(got, []string{"/"}) {
		t.Fatalf("paths = %v", got)
	}
}

func TestDeleteRefusesFolderHoldingSecrets(t *testing.T) {
	f := newFixture(t)
	a := f.create(t, "/", "a")
	f.world.holding[a.ID()] = true
	before := f.paths(t)
	_, err := f.svc.Delete(t.Context(), actor, service.DeleteInput{ProjectID: projectID, Environment: "dev", Path: "/", IDOrName: "a"})
	f.rejects(t, before, err, 400, `Cannot delete folder "a" because it contains resources. Use forceDelete=true to delete it forcefully.`)
}

func TestList(t *testing.T) {
	f := newFixture(t)
	f.create(t, "/", "b")
	f.create(t, "/", "a")
	f.create(t, "/a", "nested")
	base := service.ListInput{ProjectID: projectID, Environment: "dev", Path: "/"}

	names := func(in service.ListInput) ([]string, []string) {
		t.Helper()
		got, err := f.svc.List(t.Context(), actor, in)
		if err != nil {
			t.Fatal(err)
		}
		var n, rel []string
		for _, l := range got {
			n = append(n, l.Folder.Name())
			if l.RelativePath != nil {
				rel = append(rel, *l.RelativePath)
			}
		}
		return n, rel
	}

	if n, _ := names(base); !reflect.DeepEqual(n, []string{"a", "b"}) {
		t.Fatalf("children = %v", n)
	}
	recursive := base
	recursive.Recursive = true
	if n, rel := names(recursive); !reflect.DeepEqual(n, []string{"a", "b", "nested"}) || !reflect.DeepEqual(rel, []string{"/a", "/b", "/a/nested"}) {
		t.Fatalf("recursive = %v %v", n, rel)
	}
	missing := base
	missing.Path = "/nope"
	if n, _ := names(missing); len(n) != 0 {
		t.Fatalf("missing parent = %v", n)
	}

	a, _ := f.store.FindChildByName(t.Context(), f.env.ID, f.root.ID(), "a", false)
	since := time.Now()
	f.store.SetLastSecretModified(a.ID(), since.Add(time.Minute))
	modified := base
	modified.LastSecretModified = &since
	if n, _ := names(modified); !reflect.DeepEqual(n, []string{"a"}) {
		t.Fatalf("modified = %v", n)
	}

	_, err := f.svc.List(t.Context(), actor, service.ListInput{ProjectID: projectID, Environment: "prod", Path: "/"})
	f.rejects(t, f.paths(t), err, 404, "Environment with slug 'prod' not found")
}

func TestGet(t *testing.T) {
	f := newFixture(t)
	f.create(t, "/", "a")
	nested := f.create(t, "/a", "b")

	d, err := f.svc.Get(t.Context(), actor, nested.ID())
	if err != nil {
		t.Fatal(err)
	}
	if d.Path != "/a/b" || d.Environment.Slug != "dev" {
		t.Fatalf("detail = %+v", d)
	}

	id := uuid.New()
	_, err = f.svc.Get(t.Context(), actor, id)
	f.rejects(t, f.paths(t), err, 404, fmt.Sprintf("Folder with ID '%s' not found", id))
}
