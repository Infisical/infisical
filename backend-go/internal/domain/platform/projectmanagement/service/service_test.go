package service_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	acmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	projectsservice "github.com/infisical/api/internal/domain/platform/projects/service"
	projectstest "github.com/infisical/api/internal/domain/platform/projects/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var errDenied = errutil.Forbidden("denied")

// access is the fake of every permission dependency: it refuses what the test switched off and
// records the order of the checks.
type access struct {
	orgMember, accessAllProjects bool
	reachable                    map[string]bool
	subOrgs, pagedOrgs           []uuid.UUID
	calls                        []string
	customRoles                  []service.ListedRole
	grants                       acmodels.ActorGrants
	folderGrants                 []service.FolderGrant
}

func (a *access) AssertCreateOrgMember(context.Context, *auth.Identity) error {
	a.calls = append(a.calls, "create-org-member")
	if !a.orgMember {
		return errDenied
	}
	return nil
}

func (a *access) ListCustomRoles(_ context.Context, projects []string) ([]service.ListedRole, error) {
	a.calls = append(a.calls, "custom-roles")
	if len(projects) == 0 {
		return nil, nil
	}
	return a.customRoles, nil
}

func (a *access) ProjectGrants(context.Context, acmodels.Actor, uuid.UUID, string) (acmodels.ActorGrants, error) {
	a.calls = append(a.calls, "project-grants")
	return a.grants, nil
}

func (a *access) FolderGrants(context.Context, acmodels.Actor, string) ([]service.FolderGrant, error) {
	a.calls = append(a.calls, "folder-grants")
	return a.folderGrants, nil
}

func (a *access) AssertMember(context.Context, *auth.Identity) error {
	a.calls = append(a.calls, "org-member")
	if !a.orgMember {
		return errDenied
	}
	return nil
}

func (a *access) AssertAccessAllProjects(context.Context, *auth.Identity) error {
	a.calls = append(a.calls, "access-all-projects")
	if !a.accessAllProjects {
		return errDenied
	}
	return nil
}

func (a *access) AssertProjectAccess(_ context.Context, _ *auth.Identity, projectID string) error {
	a.calls = append(a.calls, "project-access")
	if !a.reachable[projectID] {
		return errDenied
	}
	return nil
}

func (a *access) ActiveSubOrgIDs(context.Context, uuid.UUID, uuid.UUID) ([]uuid.UUID, error) {
	return a.subOrgs, nil
}

func (a *access) PageReachableProjects(_ context.Context, page service.ReachablePage) ([]string, int, error) {
	a.pagedOrgs = page.OrgIDs
	ids := []string{}
	for id := range a.reachable {
		ids = append(ids, id)
	}
	return ids, len(ids), nil
}

type environments struct {
	live    map[string][]service.Environment
	deleted map[string][]service.DeletedEnvironment
}

func (e environments) FindLive(_ context.Context, projectIDs []string) (map[string][]service.Environment, error) {
	out := map[string][]service.Environment{}
	for _, id := range projectIDs {
		out[id] = e.live[id]
	}
	return out, nil
}

func (e environments) FindDeleted(_ context.Context, projectID string) ([]service.DeletedEnvironment, error) {
	return e.deleted[projectID], nil
}

type fixture struct {
	svc      *service.Service
	projects *projectsservice.Service
	access   *access
	envs     environments
	actor    *auth.Identity
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	fake := projectstest.NewFakeStore()
	projects := projectsservice.New(t.Context(), slog.New(slog.DiscardHandler), &projectsservice.Deps{
		Store: fake, Tx: pgtx.NewInMemoryRunner(projectsservice.Stores{Projects: fake}, fake.Snapshot),
	})
	acc := &access{orgMember: true, accessAllProjects: true, reachable: map[string]bool{}}
	envs := environments{live: map[string][]service.Environment{}, deleted: map[string][]service.DeletedEnvironment{}}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Projects: projects, OrgPermission: acc, ProjectAccess: acc, Memberships: acc, Environments: envs,
		ListingRoles: acc, ProjectPermissions: acc, ServiceTokens: serviceTokens{}, Integrations: integrations{}, FolderTree: folderTree{},
	})
	return &fixture{
		svc: svc, projects: projects, access: acc, envs: envs,
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()},
	}
}

func (f *fixture) newProject(t *testing.T, name string, reachable bool) *models.Project {
	t.Helper()
	project, err := f.projects.InsertProject(t.Context(), nil, models.NewInput{OrgID: f.actor.OrgID, Name: name, Slug: name, Type: models.TypeSecretManager})
	if err != nil {
		t.Fatal(err)
	}
	if reachable {
		f.access.reachable[project.ID()] = true
	}
	return project
}

func assertStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Status != status || apiErr.Message != message {
		t.Fatalf("want %d %q, got %v", status, message, err)
	}
}

func TestGetProject(t *testing.T) {
	ctx := t.Context()

	t.Run("returns the project with its environments", func(t *testing.T) {
		f := newFixture(t)
		project := f.newProject(t, "api", true)
		f.envs.live[project.ID()] = []service.Environment{{ID: uuid.New(), Name: "Dev", Slug: "dev"}}
		f.envs.deleted[project.ID()] = []service.DeletedEnvironment{{ID: uuid.New(), Slug: "old", DeleteAfter: time.Now()}}

		got, err := f.svc.GetProject(ctx, f.actor, project.ID())

		if err != nil || got.Project.ID() != project.ID() || len(got.Environments) != 1 || len(got.DeletedEnvironments) != 1 {
			t.Fatalf("GetProject: %+v %v", got, err)
		}
		bySlug, err := f.svc.GetProjectBySlug(ctx, f.actor, "api")
		if err != nil || bySlug.Project.ID() != project.ID() {
			t.Fatalf("GetProjectBySlug: %+v %v", bySlug, err)
		}
	})

	t.Run("a missing project is a 404 before any access check", func(t *testing.T) {
		f := newFixture(t)
		_, err := f.svc.GetProject(ctx, f.actor, "missing")
		assertStatus(t, err, http.StatusNotFound, "Project with ID 'missing' not found")
		_, err = f.svc.GetProjectBySlug(ctx, f.actor, "missing")
		assertStatus(t, err, http.StatusNotFound, "Project with slug 'missing' not found")
		if len(f.access.calls) != 0 {
			t.Fatalf("access checked for a missing project: %v", f.access.calls)
		}
	})

	t.Run("a project the actor cannot reach is refused", func(t *testing.T) {
		f := newFixture(t)
		project := f.newProject(t, "api", false)
		if _, err := f.svc.GetProject(ctx, f.actor, project.ID()); !errors.Is(err, errDenied) {
			t.Fatalf("want the access refusal, got %v", err)
		}
	})

	t.Run("a slug in another organization is not found", func(t *testing.T) {
		f := newFixture(t)
		f.newProject(t, "api", true)
		other := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
		_, err := f.svc.GetProjectBySlug(ctx, other, "api")
		assertStatus(t, err, http.StatusNotFound, "Project with slug 'api' not found")
	})
}

func TestListProjects(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t)
	mine := f.newProject(t, "mine", true)
	f.newProject(t, "theirs", false)
	f.envs.live[mine.ID()] = []service.Environment{{ID: uuid.New(), Name: "Dev", Slug: "dev"}}

	listed, total, err := f.svc.ListProjects(ctx, f.actor, service.ListInput{})

	if err != nil || total != 1 || len(listed) != 1 || listed[0].Project.ID() != mine.ID() {
		t.Fatalf("ListProjects: %+v %d %v", listed, total, err)
	}
	if len(listed[0].Environments) != 1 || listed[0].DeletedEnvironments == nil || len(listed[0].DeletedEnvironments) != 0 {
		t.Fatalf("environments: %+v", listed[0])
	}

	require.Nil(t, listed[0].Roles)
	f.access.customRoles = []service.ListedRole{{ProjectID: mine.ID(), Slug: "custom-reader"}}
	listed, total, err = f.svc.ListProjects(ctx, f.actor, service.ListInput{IncludeRoles: true})
	require.NoError(t, err)
	require.Equal(t, 1, total)
	require.Len(t, listed, 1)
	require.Equal(t, []string{"create-org-member", "custom-roles"}, f.access.calls)
	var slugs []string
	for _, role := range listed[0].Roles {
		require.Equal(t, mine.ID(), role.ProjectID)
		slugs = append(slugs, role.Slug)
	}
	require.Equal(t, []string{"custom-reader", "admin", "member", "viewer", "no-access"}, slugs)
	require.JSONEq(t, `[]`, string(listed[0].Roles[4].Permissions))

	f.access.orgMember = false
	f.access.calls = nil
	_, _, err = f.svc.ListProjects(ctx, f.actor, service.ListInput{IncludeRoles: true})
	require.ErrorIs(t, err, errDenied)
	require.Equal(t, []string{"create-org-member"}, f.access.calls)

	empty := newFixture(t)
	listed, total, err = empty.svc.ListProjects(ctx, empty.actor, service.ListInput{IncludeRoles: true})
	require.NoError(t, err)
	require.Empty(t, listed)
	require.Zero(t, total)
	require.Equal(t, []string{"create-org-member", "custom-roles"}, empty.access.calls)
}

func TestGetMyPermissions(t *testing.T) {
	f := newFixture(t)
	project := f.newProject(t, "permissions", true)
	_, err := f.svc.GetMyPermissions(t.Context(), f.actor, "missing")
	assertStatus(t, err, http.StatusNotFound, "Project with missing not found")
	require.Empty(t, f.access.calls)

	_, err = f.svc.GetMyPermissions(t.Context(), f.actor, project.ID())
	var refusal *errutil.Error
	require.ErrorAs(t, err, &refusal)
	require.Equal(t, "ProjectMembershipNotFound", refusal.Name)
	require.Equal(t, []string{"project-grants"}, f.access.calls)

	scope := acmodels.ProjectScope(f.actor.OrgID, project.ID())
	membership := acmodels.RestoreHeldMembership(acmodels.HeldMembershipRecord{
		ID: uuid.New(), Scope: scope, Actor: acmodels.Actor{Kind: acmodels.ActorUser, ID: f.actor.ActorID},
		IsActive: true, Roles: []acmodels.RoleAssignmentRecord{{Role: "no-access"}},
	})
	f.access.grants = acmodels.RestoreActorGrants([]acmodels.HeldMembership{membership}, nil, nil, "")
	view, err := f.svc.GetMyPermissions(t.Context(), f.actor, project.ID())
	require.NoError(t, err)
	require.NotNil(t, view.Permissions)
	require.Empty(t, view.Permissions)
	require.Equal(t, []service.MembershipView{{ID: membership.ID(), UserID: &f.actor.ActorID, Roles: []service.MembershipRole{{Role: "no-access"}}}}, view.Memberships)

	f.access.folderGrants = []service.FolderGrant{{ID: uuid.New(), Role: "read", Path: "/shared", Environment: "dev", Recursive: true}}
	view, err = f.svc.GetMyPermissions(t.Context(), f.actor, project.ID())
	require.NoError(t, err)
	require.Contains(t, view.Permissions, []any{"readValue", "secrets", map[string]any{"environment": "dev", "secretPath": map[string]any{"$glob": "/shared/**"}}})
	f.access.folderGrants[0].Role = "invalid"
	_, err = f.svc.GetMyPermissions(t.Context(), f.actor, project.ID())
	require.ErrorAs(t, err, &refusal)
	require.Equal(t, "FolderRoleInvalid", refusal.Name)
}

func TestSearchProjects(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t)
	f.newProject(t, "api", true)
	f.newProject(t, "web", false)

	hits, total, err := f.svc.SearchProjects(ctx, f.actor, service.SearchInput{SortBy: models.SearchSortName, Limit: 20})
	if err != nil || total != 2 || len(hits) != 2 || hits[0].Project.Name() != "api" {
		t.Fatalf("SearchProjects: %+v %d %v", hits, total, err)
	}

	f.access.orgMember = false
	if _, _, err := f.svc.SearchProjects(ctx, f.actor, service.SearchInput{Limit: 20}); !errors.Is(err, errDenied) {
		t.Fatalf("want the org refusal, got %v", err)
	}
}

func TestListDeletedProjects(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t)
	project := f.newProject(t, "gone", true)
	project.SoftDelete(false, true, models.DeletedBy{Type: "user", ID: f.actor.ActorID}, time.Now())
	if _, err := f.projects.SoftDeleteProject(ctx, project); err != nil {
		t.Fatal(err)
	}

	deleted, err := f.svc.ListDeletedProjects(ctx, f.actor, "")
	if err != nil || len(deleted) != 1 || deleted[0].ID != project.ID() {
		t.Fatalf("ListDeletedProjects: %+v %v", deleted, err)
	}

	f.access.accessAllProjects = false
	if _, err := f.svc.ListDeletedProjects(ctx, f.actor, ""); !errors.Is(err, errDenied) {
		t.Fatalf("want the admin-console refusal, got %v", err)
	}
}

func TestListAccessibleWithSubOrgs(t *testing.T) {
	f := newFixture(t)
	subOrg, otherOrg := uuid.New(), uuid.New()
	f.access.subOrgs = []uuid.UUID{subOrg}
	own := f.newProject(t, "own", true)
	f.newProject(t, "unreachable", false)
	insert := func(orgID uuid.UUID, name string) *models.Project {
		project, err := f.projects.InsertProject(t.Context(), nil, models.NewInput{OrgID: orgID, Name: name, Slug: name, Type: models.TypeKMS})
		if err != nil {
			t.Fatal(err)
		}
		f.access.reachable[project.ID()] = true
		return project
	}
	inSubOrg := insert(subOrg, "sub")
	insert(otherOrg, "elsewhere")

	got, err := f.svc.ListAccessibleWithSubOrgs(t.Context(), f.actor)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].ID() != own.ID() || got[1].ID() != inSubOrg.ID() {
		t.Fatalf("want the org's and the sub-org's reachable projects, got %d", len(got))
	}
	if len(f.access.pagedOrgs) != 2 || f.access.pagedOrgs[0] != f.actor.OrgID || f.access.pagedOrgs[1] != subOrg {
		t.Fatalf("memberships were paged over %v", f.access.pagedOrgs)
	}
}
