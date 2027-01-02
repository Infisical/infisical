package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/agentvault/models"
	"github.com/infisical/api/internal/domain/agentvault/agentvault/service"
	"github.com/infisical/api/internal/domain/agentvault/agentvault/store"
	agentvaulttest "github.com/infisical/api/internal/domain/agentvault/agentvault/testing"
	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type membership struct{ err error }

func (m membership) AssertAgentVaultMember(context.Context, *auth.Identity, string) error {
	return m.err
}

type grants struct{ held accesscontrol.ActorGrants }

func (g grants) ProjectGrants(context.Context, accesscontrol.Actor, uuid.UUID, string) (accesscontrol.ActorGrants, error) {
	return g.held, nil
}

func held(actor accesscontrol.Actor, roles ...accesscontrol.RoleAssignmentRecord) accesscontrol.HeldMembership {
	return accesscontrol.RestoreHeldMembership(accesscontrol.HeldMembershipRecord{ID: uuid.New(), Actor: actor, IsActive: true, Roles: roles})
}

func role(slug string) accesscontrol.RoleAssignmentRecord {
	return accesscontrol.RoleAssignmentRecord{ID: uuid.New(), Role: slug}
}

func customRole(slug string) accesscontrol.RoleAssignmentRecord {
	return accesscontrol.RoleAssignmentRecord{ID: uuid.New(), Role: accesscontrol.CustomSlug, CustomRoleSlug: slug, CustomRolePermissions: []byte("[]")}
}

type fixture struct {
	fake    *agentvaulttest.Fake
	org     uuid.UUID
	project string
	user    uuid.UUID
	actor   *auth.Identity
}

func newFixture(t *testing.T) *fixture {
	fake := agentvaulttest.NewFake()
	org := fake.Org(t)
	user := fake.User(t)
	return &fixture{
		fake: fake, org: org, user: user,
		project: fake.Project(t, org, "agent-vault", false, false),
		actor:   &auth.Identity{Actor: auth.ActorTypeUser, ActorID: user, OrgID: org},
	}
}

func (f *fixture) service(memberErr error, memberships ...accesscontrol.HeldMembership) *service.Service {
	return service.New(slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store:       f.fake,
		Membership:  membership{err: memberErr},
		ActorGrants: grants{held: accesscontrol.RestoreActorGrants(memberships, nil, nil, "")},
	})
}

func (f *fixture) self() accesscontrol.Actor {
	return accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: f.user}
}

func TestAdminGetsAdminRulesAndReachesEverything(t *testing.T) {
	f := newFixture(t)
	reach, err := f.service(nil, held(f.self(), role("admin"))).GetReachability(t.Context(), f.actor, f.project)
	if err != nil {
		t.Fatal(err)
	}
	if !reach.Can(models.ActionReadValue, models.SubVariables) || !reach.Can(models.ActionRevokeAny, models.SubSessions) {
		t.Fatal("admin must hold the admin set")
	}
	if !reach.ReachesEveryBundle || !reach.AccessBundles.All || !reach.GrantedServices.All || !reach.GrantedSkills.All {
		t.Fatalf("admin reach = %+v", reach.Reach)
	}
}

func TestCustomRoleIsMember(t *testing.T) {
	f := newFixture(t)
	permission, err := f.service(nil, held(f.self(), customRole("auditor"))).GetPermission(t.Context(), f.actor, f.project)
	if err != nil {
		t.Fatal(err)
	}
	if !permission.Can(models.ActionRead, models.SubAccessBundles) || permission.Can(models.ActionCreate, models.SubAccessBundles) {
		t.Fatal("a custom role must get the member set")
	}
	err = permission.Assert(models.ActionReadAny, models.SubSessions)
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != 403 || appErr.Name != "PermissionDenied" ||
		appErr.Message != "You are not allowed to read-any on agent-vault-sessions" {
		t.Fatalf("Assert = %v", err)
	}
}

func TestCustomRoleSluggedAdminReachesEveryBundleWithMemberRules(t *testing.T) {
	f := newFixture(t)
	permission, err := f.service(nil, held(f.self(), customRole("admin"))).GetPermission(t.Context(), f.actor, f.project)
	if err != nil {
		t.Fatal(err)
	}
	if !permission.ReachesEveryBundle || permission.Can(models.ActionCreate, models.SubAccessBundles) {
		t.Fatal("a custom admin slug reaches every bundle but holds only member rules")
	}
}

func TestExpiredRoleGrantsNothing(t *testing.T) {
	f := newFixture(t)
	past := time.Now().Add(-time.Hour)
	expired := role("admin")
	expired.IsTemporary, expired.TemporaryAccessEndTime = true, &past
	permission, err := f.service(nil, held(f.self(), expired)).GetPermission(t.Context(), f.actor, f.project)
	if err != nil {
		t.Fatal(err)
	}
	if permission.ReachesEveryBundle || permission.Can(models.ActionRead, models.SubAccessBundles) {
		t.Fatal("an expired role must grant nothing")
	}
}

func TestMemberReachesGrantsFromLiveGroupsOnly(t *testing.T) {
	f := newFixture(t)
	liveGroup := f.fake.Group(t, f.org, f.user)
	deadGroup := f.fake.Group(t, f.org, f.user)
	direct := f.fake.Resource(t, store.ResourceAccessBundle, f.project, false, "")
	viaLive := f.fake.Resource(t, store.ResourceAccessBundle, f.project, false, "")
	viaDead := f.fake.Resource(t, store.ResourceAccessBundle, f.project, false, "")
	service := f.fake.Resource(t, store.ResourceService, f.project, false, "")
	for _, seed := range []agentvaulttest.GrantSeed{
		{ProjectID: f.project, ResourceType: models.ResourceTypeAccessBundle, ResourceID: direct, UserID: f.user, IsActive: true},
		{ProjectID: f.project, ResourceType: models.ResourceTypeAccessBundle, ResourceID: viaLive, GroupID: &liveGroup, IsActive: true},
		{ProjectID: f.project, ResourceType: models.ResourceTypeAccessBundle, ResourceID: viaDead, GroupID: &deadGroup, IsActive: true},
		{ProjectID: f.project, ResourceType: models.ResourceTypeService, ResourceID: service, UserID: f.user, IsActive: true},
	} {
		f.fake.Grant(t, seed)
	}
	svc := f.service(nil,
		held(f.self(), role("member")),
		held(accesscontrol.Actor{Kind: accesscontrol.ActorGroup, ID: liveGroup}, role("member")),
		held(accesscontrol.Actor{Kind: accesscontrol.ActorGroup, ID: deadGroup}))
	reach, err := svc.GetReachability(t.Context(), f.actor, f.project)
	if err != nil {
		t.Fatal(err)
	}
	if !reach.AccessBundles.Contains(direct) || !reach.AccessBundles.Contains(viaLive) || reach.AccessBundles.Contains(viaDead) {
		t.Fatalf("bundles = %+v", reach.AccessBundles)
	}
	if !reach.GrantedServices.Contains(service) || len(reach.GrantedSkills.IDs) != 0 {
		t.Fatalf("reach = %+v", reach.Reach)
	}
}

func TestGrantedReachabilityKeepsAdminHeldGrants(t *testing.T) {
	f := newFixture(t)
	bundle := f.fake.Resource(t, store.ResourceAccessBundle, f.project, false, "")
	f.fake.Grant(t, agentvaulttest.GrantSeed{ProjectID: f.project, ResourceType: models.ResourceTypeAccessBundle, ResourceID: bundle, UserID: f.user, IsActive: true})
	granted, err := f.service(nil, held(f.self(), role("admin"))).GetGrantedReachability(t.Context(), f.actor, f.project)
	if err != nil {
		t.Fatal(err)
	}
	if !granted.AccessBundles.All || granted.Held.AccessBundles.All || !granted.Held.AccessBundles.Contains(bundle) {
		t.Fatalf("granted = %+v held = %+v", granted.Reach, granted.Held)
	}
}

func TestNonMemberIsRefusedBeforeGrantsAreRead(t *testing.T) {
	f := newFixture(t)
	refusal := errutil.Forbidden("not a member").WithName("ProjectMembershipNotFound")
	if _, err := f.service(refusal).GetPermission(t.Context(), f.actor, f.project); !errors.Is(err, refusal) {
		t.Fatalf("GetPermission = %v", err)
	}
}

func TestResolveProject(t *testing.T) {
	f := newFixture(t)
	svc := f.service(nil)
	if got, err := svc.ResolveProject(t.Context(), f.actor, f.project, "/x"); err != nil || got != f.project {
		t.Fatalf("explicit = %q, %v", got, err)
	}
	other := f.fake.Project(t, f.fake.Org(t), "agent-vault", false, false)
	_, err := svc.ResolveProject(t.Context(), f.actor, other, "/x")
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != 404 ||
		appErr.Message != "Agent Vault project with ID '"+other+"' not found in this organization" {
		t.Fatalf("other org = %v", err)
	}
	_, err = svc.ResolveProject(t.Context(), f.actor, "", "/x")
	if !errors.As(err, &appErr) || appErr.Status != 400 || appErr.Message != service.MissingProjectIDMessage {
		t.Fatalf("no original = %v", err)
	}
	original := f.fake.Project(t, f.org, "agent-vault", true, false)
	if got, err := svc.ResolveProject(t.Context(), f.actor, "", "/x"); err != nil || got != original {
		t.Fatalf("fallback = %q, %v", got, err)
	}
}

func TestResolveFromResourceHidesNonMembership(t *testing.T) {
	f := newFixture(t)
	bundle := f.fake.Resource(t, store.ResourceAccessBundle, f.project, false, "")
	refusal := errutil.Forbidden("not a member").WithName("ProjectMembershipNotFound")
	for _, svc := range []*service.Service{f.service(refusal), f.service(nil)} {
		missing := uuid.NewString()
		_, err := svc.ResolveFromResource(t.Context(), f.actor, store.ResourceAccessBundle, missing)
		var appErr *errutil.Error
		if !errors.As(err, &appErr) || appErr.Status != 404 || appErr.Message != "Access bundle with ID '"+missing+"' not found" {
			t.Fatalf("missing = %v", err)
		}
	}
	_, err := f.service(refusal).ResolveFromResource(t.Context(), f.actor, store.ResourceAccessBundle, bundle)
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != 404 || appErr.Message != "Access bundle with ID '"+bundle+"' not found" {
		t.Fatalf("non member = %v", err)
	}
	if got, err := f.service(nil).ResolveFromResource(t.Context(), f.actor, store.ResourceAccessBundle, bundle); err != nil || got != f.project {
		t.Fatalf("member = %q, %v", got, err)
	}
}
