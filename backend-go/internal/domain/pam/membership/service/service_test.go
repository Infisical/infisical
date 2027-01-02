package service_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/membership/models"
	"github.com/infisical/api/internal/domain/pam/membership/service"
	pammembershiptest "github.com/infisical/api/internal/domain/pam/membership/testing"
	permmodels "github.com/infisical/api/internal/domain/pam/permission/models"
	permservice "github.com/infisical/api/internal/domain/pam/permission/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type products struct {
	admins   map[uuid.UUID]bool
	canRead  bool
	readAsks int
}

func (p *products) IsAdmin(_ context.Context, actor *auth.Identity, _ string) (bool, error) {
	return p.admins[actor.ActorID], nil
}

func (p *products) AssertRead(_ context.Context, _ *auth.Identity, _, subject string) error {
	p.readAsks++
	if !p.canRead {
		return errutil.Forbidden("You are not allowed to read on %s", subject).WithName("PermissionDenied")
	}
	return nil
}

// permissions grants the caller a fixed role per folder or account.
type permissions struct {
	roles map[uuid.UUID]permmodels.ResourceRole
}

func (p *permissions) GetPermission(_ context.Context, _ permservice.Caller, _, folderID, accountID string) (*permmodels.Permission, error) {
	id := folderID
	resourceType := permmodels.ResourceFolder
	if accountID != "" {
		id, resourceType = accountID, permmodels.ResourceAccount
	}
	role, ok := p.roles[uuid.MustParse(id)]
	if !ok {
		return permmodels.NoPermission(), nil
	}
	return permmodels.NewPermission(false, []permmodels.Membership{{
		ID: uuid.New(), IsActive: true, ResourceType: resourceType, ResourceID: id,
		Roles: []permmodels.RoleGrant{{Slug: string(role)}},
	}}, time.Now())
}

func (p *permissions) ResourceIDsWithActions(_ context.Context, _ permservice.Caller, _ string, filter permmodels.ActionFilter) (permservice.ResourceIDs, error) {
	var out permservice.ResourceIDs
	for id, role := range p.roles {
		if filter.Allows(string(role)) {
			out.FolderIDs = append(out.FolderIDs, id.String())
		}
	}
	return out, nil
}

type directory struct {
	users      map[uuid.UUID]bool
	groups     map[uuid.UUID]bool
	identities map[uuid.UUID]models.IdentityRecord
	folders    map[uuid.UUID]bool
	accounts   map[uuid.UUID]models.Account
	usernames  map[string]uuid.UUID
	ambiguous  []string
}

func (d *directory) User(_ context.Context, id uuid.UUID) (*models.UserRecord, error) {
	if !d.users[id] {
		return nil, nil
	}
	return &models.UserRecord{ID: id}, nil
}

func (d *directory) GroupExists(_ context.Context, id uuid.UUID) (bool, error) {
	return d.groups[id], nil
}

func (d *directory) Identity(_ context.Context, id uuid.UUID) (*models.IdentityRecord, error) {
	i, ok := d.identities[id]
	if !ok {
		return nil, nil
	}
	return &i, nil
}

func (d *directory) Identities(_ context.Context, ids []uuid.UUID) (map[uuid.UUID]models.IdentityRecord, error) {
	out := map[uuid.UUID]models.IdentityRecord{}
	for _, id := range ids {
		if i, ok := d.identities[id]; ok {
			out[id] = i
		}
	}
	return out, nil
}

func (d *directory) FolderExists(_ context.Context, _ string, id uuid.UUID) (bool, error) {
	return d.folders[id], nil
}

func (d *directory) Account(_ context.Context, id uuid.UUID) (*models.Account, error) {
	a, ok := d.accounts[id]
	if !ok {
		return nil, nil
	}
	return &a, nil
}

func (d *directory) UsersByIdentifier(_ context.Context, _ uuid.UUID, identifiers []string) (map[string]uuid.UUID, []string, error) {
	found := map[string]uuid.UUID{}
	for _, i := range identifiers {
		if id, ok := d.usernames[i]; ok {
			found[i] = id
		}
	}
	return found, d.ambiguous, nil
}

type sessions struct{ closed [][]uuid.UUID }

func (s *sessions) CloseLosingAccess(_ context.Context, _ *pgtx.Tx, _ string, _ uuid.UUID, userIDs, identityIDs []uuid.UUID) error {
	s.closed = append(s.closed, append(append([]uuid.UUID{}, userIDs...), identityIDs...))
	return nil
}

type approvals struct{ removed []models.Subject }

func (a *approvals) RemoveFromFolderPolicies(_ context.Context, _ *pgtx.Tx, _ string, _ *uuid.UUID, s models.Subject) error {
	a.removed = append(a.removed, s)
	return nil
}

type limits struct{ limits licensemodels.ResourceLimits }

func (l *limits) ResourceLimits(context.Context, uuid.UUID) licensemodels.ResourceLimits {
	return l.limits
}

type meter struct{ calls int }

func (m *meter) PamIdentitiesChanged(context.Context, uuid.UUID) { m.calls++ }

type events struct{ recorded []service.Event }

func (e *events) Record(_ context.Context, _ *auth.Identity, _ string, ev service.Event) {
	e.recorded = append(e.recorded, ev)
}

type noLocks struct{}

func (noLocks) OrgAccess(context.Context, uuid.UUID, []uuid.UUID) error { return nil }
func (noLocks) ProjectAdmins(context.Context, string) error             { return nil }

type env struct {
	t         *testing.T
	svc       *service.Service
	store     *pammembershiptest.FakeStore
	products  *products
	perms     *permissions
	dir       *directory
	sessions  *sessions
	approvals *approvals
	limits    *limits
	meter     *meter
	events    *events
	now       time.Time
	orgID     uuid.UUID
	projectID string
	admin     *auth.Identity
}

func newEnv(t *testing.T) *env {
	fake := pammembershiptest.NewFakeStore()
	e := &env{
		t: t, store: fake, products: &products{admins: map[uuid.UUID]bool{}, canRead: true},
		perms: &permissions{roles: map[uuid.UUID]permmodels.ResourceRole{}},
		dir: &directory{users: map[uuid.UUID]bool{}, groups: map[uuid.UUID]bool{}, identities: map[uuid.UUID]models.IdentityRecord{},
			folders: map[uuid.UUID]bool{}, accounts: map[uuid.UUID]models.Account{}, usernames: map[string]uuid.UUID{}},
		sessions: &sessions{}, approvals: &approvals{}, limits: &limits{limits: licensemodels.NoResourceLimits()},
		meter: &meter{}, events: &events{}, now: time.Now(),
	}
	e.orgID = fake.NewOrg(t)
	e.projectID = fake.NewPamProject(t, e.orgID)
	e.svc = service.New(&service.Deps{
		Tx:      pgtx.NewInMemoryRunner(service.Stores{Members: fake, Locks: noLocks{}}, fake.Snapshot),
		Members: fake, Products: e.products, Permissions: e.perms, Directory: e.dir, Sessions: e.sessions,
		Approvals: e.approvals, Limits: e.limits, Meter: e.meter, Events: e.events,
		Now: func() time.Time { return e.now },
	})
	adminID := e.user(true)
	e.products.admins[adminID] = true
	e.admin = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: adminID, OrgID: e.orgID, RootOrgID: e.orgID}
	e.mustAdd(models.User(adminID), "admin")
	return e
}

func (e *env) user(active bool) uuid.UUID {
	id := e.store.NewUser(e.t, e.orgID, active)
	e.dir.users[id] = true
	return id
}

func (e *env) identity(projectID *string) uuid.UUID {
	id := e.store.NewIdentity(e.t, e.orgID, true)
	e.dir.identities[id] = models.IdentityRecord{ID: id, Name: "machine", OrgID: e.orgID, ProjectID: projectID}
	return id
}

func (e *env) group(userIDs ...uuid.UUID) uuid.UUID {
	id := e.store.NewGroup(e.t, e.orgID, true, userIDs, nil)
	e.dir.groups[id] = true
	return id
}

func (e *env) folder() uuid.UUID {
	id := uuid.New()
	e.dir.folders[id] = true
	return id
}

func (e *env) mustAdd(s models.Subject, role string) *service.Result {
	e.t.Helper()
	r, err := e.svc.AddProductMember(context.Background(), e.admin, e.projectID, s, role)
	if err != nil {
		e.t.Fatalf("AddProductMember: %v", err)
	}
	return r
}

func (e *env) members() []models.Member {
	e.t.Helper()
	m, err := e.store.ListProjectMembers(context.Background(), e.projectID)
	if err != nil {
		e.t.Fatal(err)
	}
	return m
}

func (e *env) folderMembers(folderID uuid.UUID) []models.Member {
	e.t.Helper()
	m, err := e.store.ListResourceMembers(context.Background(), e.projectID, models.Resource{Type: models.ResourceFolder, ID: folderID})
	if err != nil {
		e.t.Fatal(err)
	}
	return m
}

func (e *env) capFolders(limit int) {
	plan, err := licensemodels.RestorePlan(map[string]any{"pamMembersPerFolderLimit": limit})
	if err != nil {
		e.t.Fatal(err)
	}
	e.limits.limits = licensemodels.ResourceLimitsFromPlan(plan)
}

func assertErr(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) {
		t.Fatalf("got %v, want %d %q", err, status, message)
	}
	if e.Status != status || e.Message != message {
		t.Fatalf("got %d %q, want %d %q", e.Status, e.Message, status, message)
	}
}

func roleOf(members []models.Member, s models.Subject) string {
	for _, m := range members {
		if m.Subject == s {
			return m.Role("")
		}
	}
	return ""
}

func TestAddProductMember(t *testing.T) {
	ctx := context.Background()
	t.Run("adds a user, drops their access requests and meters", func(t *testing.T) {
		e := newEnv(t)
		u := e.user(true)
		e.store.AddAccessRequest(t, e.projectID, u)
		meterBefore := e.meter.calls
		r, err := e.svc.AddProductMember(ctx, e.admin, e.projectID, models.User(u), "member")
		if err != nil {
			t.Fatal(err)
		}
		if r.Role != "member" || roleOf(e.members(), models.User(u)) != "member" {
			t.Fatalf("role = %q", r.Role)
		}
		if e.store.AccessRequests(t, e.projectID) != 0 || e.meter.calls != meterBefore+1 {
			t.Fatal("access requests kept or usage not metered")
		}
	})

	rejections := []struct {
		name    string
		setup   func(e *env) (*auth.Identity, models.Subject, string)
		status  int
		message string
	}{
		{"non-admin caller", func(e *env) (*auth.Identity, models.Subject, string) {
			caller := *e.admin
			caller.ActorID = e.user(true)
			return &caller, models.User(e.user(true)), "member"
		}, 403, "Only PAM product admins can perform this action"},
		{"invalid role", func(e *env) (*auth.Identity, models.Subject, string) {
			return e.admin, models.User(e.user(true)), "owner"
		}, 400, "Invalid product role 'owner'. Expected: admin, member"},
		{"unknown user", func(e *env) (*auth.Identity, models.Subject, string) {
			id := uuid.MustParse("00000000-0000-0000-0000-000000000001")
			return e.admin, models.User(id), "member"
		}, 404, "User with ID '00000000-0000-0000-0000-000000000001' not found"},
		{"inactive org user", func(e *env) (*auth.Identity, models.Subject, string) {
			return e.admin, models.User(e.user(false)), "member"
		}, 400, "User must be an active member of this organization"},
		{"group from another org", func(e *env) (*auth.Identity, models.Subject, string) {
			id := e.store.NewGroup(t, uuid.New(), true, nil, nil)
			e.dir.groups[id] = true
			return e.admin, models.Group(id), "member"
		}, 400, "Group does not belong to this organization"},
		{"identity scoped to another project", func(e *env) (*auth.Identity, models.Subject, string) {
			other := "other-project"
			return e.admin, models.Identity(e.identity(&other)), "member"
		}, 400, "Identities scoped to another project cannot be added as PAM members"},
		{"existing member", func(e *env) (*auth.Identity, models.Subject, string) {
			return e.admin, models.User(e.admin.ActorID), "member"
		}, 400, "User is already a member of this PAM product"},
	}
	for _, tc := range rejections {
		t.Run("rejects "+tc.name, func(t *testing.T) {
			e := newEnv(t)
			caller, subject, role := tc.setup(e)
			before := len(e.members())
			_, err := e.svc.AddProductMember(ctx, caller, e.projectID, subject, role)
			assertErr(t, err, tc.status, tc.message)
			if len(e.members()) != before || len(e.events.recorded) != 1 {
				t.Fatal("rejected add changed state")
			}
		})
	}
}

func TestAddProductUsers(t *testing.T) {
	ctx := context.Background()
	t.Run("names the same person by id and username without attaching them twice", func(t *testing.T) {
		e := newEnv(t)
		u := e.user(true)
		e.dir.usernames["robert@example.com"] = u
		res, err := e.svc.AddProductUsers(ctx, e.admin, e.projectID, []uuid.UUID{u}, []string{"robert@example.com"}, "member")
		if err != nil {
			t.Fatal(err)
		}
		if len(res.Memberships) != 1 || len(res.Skipped) != 0 {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("skips existing members with the identifier the caller sent", func(t *testing.T) {
		e := newEnv(t)
		e.dir.usernames["admin@example.com"] = e.admin.ActorID
		res, err := e.svc.AddProductUsers(ctx, e.admin, e.projectID, nil, []string{"admin@example.com"}, "member")
		if err != nil {
			t.Fatal(err)
		}
		if len(res.Memberships) != 0 || len(res.Skipped) != 1 || res.Skipped[0] != "admin@example.com" {
			t.Fatalf("got %+v", res)
		}
	})
	t.Run("refuses an identifier that reaches two accounts", func(t *testing.T) {
		e := newEnv(t)
		e.dir.ambiguous = []string{"rob"}
		before := len(e.members())
		_, err := e.svc.AddProductUsers(ctx, e.admin, e.projectID, nil, []string{"rob"}, "member")
		assertErr(t, err, 400, "Identifier(s) 'rob' match more than one SSO account in this organization. Use the user's email address instead, or contact support to resolve the duplicate.")
		if len(e.members()) != before {
			t.Fatal("state changed")
		}
	})
	t.Run("rejects an identifier nothing resolves, naming what the caller sent", func(t *testing.T) {
		e := newEnv(t)
		inactive := e.user(false)
		active := e.user(true)
		before := len(e.members())
		_, err := e.svc.AddProductUsers(ctx, e.admin, e.projectID, []uuid.UUID{active, inactive}, []string{"nobody@example.com"}, "member")
		assertErr(t, err, 400, "Cannot add 'nobody@example.com', '"+inactive.String()+"' to Privileged Access Manager because they are not an active member of this organization. Invite them to the organization first.")
		if len(e.members()) != before {
			t.Fatal("state changed")
		}
	})
}

func TestProductAdminRetention(t *testing.T) {
	ctx := context.Background()
	t.Run("refuses last-admin removal before deleting anything", func(t *testing.T) {
		e := newEnv(t)
		other := e.user(true)
		e.mustAdd(models.User(other), "member")
		e.products.admins[other] = true
		caller := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: other, OrgID: e.orgID}
		_, err := e.svc.RemoveProductMember(ctx, caller, e.projectID, models.User(e.admin.ActorID))
		assertErr(t, err, 400, models.LastAdminRefusal)
		if roleOf(e.members(), models.User(e.admin.ActorID)) != "admin" {
			t.Fatal("admin removed")
		}
	})
	t.Run("refuses last-admin demotion before changing the role", func(t *testing.T) {
		e := newEnv(t)
		other := e.user(true)
		e.mustAdd(models.User(other), "member")
		e.products.admins[other] = true
		caller := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: other, OrgID: e.orgID}
		_, err := e.svc.UpdateProductMemberRole(ctx, caller, e.projectID, models.User(e.admin.ActorID), "member")
		assertErr(t, err, 400, models.LastAdminRefusal)
		if roleOf(e.members(), models.User(e.admin.ActorID)) != "admin" {
			t.Fatal("admin demoted")
		}
	})
	t.Run("allows demotion when another admin remains", func(t *testing.T) {
		e := newEnv(t)
		other := e.user(true)
		e.mustAdd(models.User(other), "admin")
		if _, err := e.svc.UpdateProductMemberRole(ctx, e.admin, e.projectID, models.User(other), "member"); err != nil {
			t.Fatal(err)
		}
		if roleOf(e.members(), models.User(other)) != "member" {
			t.Fatal("role not changed")
		}
	})
	t.Run("refuses changing your own membership", func(t *testing.T) {
		e := newEnv(t)
		_, err := e.svc.UpdateProductMemberRole(ctx, e.admin, e.projectID, models.User(e.admin.ActorID), "member")
		assertErr(t, err, 403, "You cannot modify your own membership")
		_, err = e.svc.RemoveProductMember(ctx, e.admin, e.projectID, models.User(e.admin.ActorID))
		assertErr(t, err, 403, "You cannot modify your own membership")
	})
}

func TestRemoveProductMember(t *testing.T) {
	ctx := context.Background()
	t.Run("drops resource memberships, folder policy entries and sessions", func(t *testing.T) {
		e := newEnv(t)
		u := e.user(true)
		e.mustAdd(models.User(u), "member")
		f := e.folder()
		e.perms.roles[f] = permmodels.ResourceRoleAdmin
		if _, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(u), "connector", nil); err != nil {
			t.Fatal(err)
		}
		if _, err := e.svc.RemoveProductMember(ctx, e.admin, e.projectID, models.User(u)); err != nil {
			t.Fatal(err)
		}
		if roleOf(e.members(), models.User(u)) != "" || len(e.folderMembers(f)) != 0 {
			t.Fatal("memberships left behind")
		}
		if len(e.approvals.removed) != 1 || len(e.sessions.closed) != 1 {
			t.Fatalf("cleanup: approvals=%v sessions=%v", e.approvals.removed, e.sessions.closed)
		}
	})
	t.Run("rejects a PAM-managed identity", func(t *testing.T) {
		e := newEnv(t)
		id := e.identity(&e.projectID)
		e.mustAdd(models.Identity(id), "member")
		_, err := e.svc.RemoveProductMember(ctx, e.admin, e.projectID, models.Identity(id))
		assertErr(t, err, 400, "This identity is managed by PAM. Delete the identity instead of removing its membership.")
		if roleOf(e.members(), models.Identity(id)) != "member" {
			t.Fatal("identity removed")
		}
	})
	t.Run("rejects a non-member", func(t *testing.T) {
		e := newEnv(t)
		_, err := e.svc.RemoveProductMember(ctx, e.admin, e.projectID, models.Group(e.group()))
		assertErr(t, err, 404, "Group is not a member of this PAM product")
	})
}

func TestListProductMembers(t *testing.T) {
	ctx := context.Background()
	t.Run("refuses a caller who cannot read members before listing", func(t *testing.T) {
		e := newEnv(t)
		e.products.canRead = false
		_, err := e.svc.ListProductMembers(ctx, e.admin, e.projectID)
		assertErr(t, err, 403, "You are not allowed to read on member")
		_, err = e.svc.ListProductIdentities(ctx, e.admin, e.projectID)
		assertErr(t, err, 403, "You are not allowed to read on identity")
	})
	t.Run("enriches identity members", func(t *testing.T) {
		e := newEnv(t)
		id := e.identity(nil)
		e.mustAdd(models.Identity(id), "member")
		got, err := e.svc.ListProductIdentities(ctx, e.admin, e.projectID)
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 1 || got[0].Identity.Name != "machine" || got[0].Identity.OrgID != e.orgID {
			t.Fatalf("got %+v", got)
		}
	})
}

func TestCapabilities(t *testing.T) {
	e := newEnv(t)
	e.perms.roles[e.folder()] = permmodels.ResourceRoleAuditor
	c, err := e.svc.Capabilities(context.Background(), e.admin, e.projectID)
	if err != nil {
		t.Fatal(err)
	}
	want := service.Capabilities{IsProductAdmin: true, IsResourceAdmin: false, CanViewSessions: true, CanViewAuditLogs: true}
	if *c != want {
		t.Fatalf("got %+v, want %+v", *c, want)
	}
}

func TestAddFolderMember(t *testing.T) {
	ctx := context.Background()
	setup := func(t *testing.T) (*env, uuid.UUID, uuid.UUID) {
		e := newEnv(t)
		f := e.folder()
		e.perms.roles[f] = permmodels.ResourceRoleAdmin
		u := e.user(true)
		e.mustAdd(models.User(u), "member")
		return e, f, u
	}
	t.Run("grants temporary access with an ms-style expiry", func(t *testing.T) {
		e, f, u := setup(t)
		expiry := "1h"
		r, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(u), "connector", &expiry)
		if err != nil {
			t.Fatal(err)
		}
		if r.ExpiresAt == nil || !r.ExpiresAt.Equal(e.now.Add(time.Hour)) {
			t.Fatalf("expiresAt = %v", r.ExpiresAt)
		}
	})
	t.Run("replaces a membership whose access lapsed", func(t *testing.T) {
		e, f, u := setup(t)
		expiry := "1s"
		if _, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(u), "connector", &expiry); err != nil {
			t.Fatal(err)
		}
		e.now = e.now.Add(time.Minute)
		if _, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(u), "operator", nil); err != nil {
			t.Fatal(err)
		}
		if got := e.folderMembers(f); len(got) != 1 || got[0].Role("") != "operator" {
			t.Fatalf("got %+v", got)
		}
	})
	t.Run("clears folder policy entries of lapsed members under a cap", func(t *testing.T) {
		e, f, u := setup(t)
		gone := e.user(true)
		e.mustAdd(models.User(gone), "member")
		expiry := "1s"
		if _, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(gone), "connector", &expiry); err != nil {
			t.Fatal(err)
		}
		e.now = e.now.Add(time.Minute)
		e.capFolders(1)
		if _, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(u), "connector", nil); err != nil {
			t.Fatal(err)
		}
		if len(e.approvals.removed) != 1 || e.approvals.removed[0] != models.User(gone) {
			t.Fatalf("removed = %v", e.approvals.removed)
		}
	})
	t.Run("adds while the folder is under its cap", func(t *testing.T) {
		e, f, u := setup(t)
		e.capFolders(1)
		if _, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(u), "connector", nil); err != nil {
			t.Fatal(err)
		}
	})

	rejections := []struct {
		name    string
		run     func(e *env, f, u uuid.UUID) error
		status  int
		message string
	}{
		{"missing folder", func(e *env, _, u uuid.UUID) error {
			_, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, uuid.MustParse("00000000-0000-0000-0000-000000000002"), models.User(u), "connector", nil)
			return err
		}, 404, "Folder with ID '00000000-0000-0000-0000-000000000002' not found"},
		{"caller without manage-members", func(e *env, f, u uuid.UUID) error {
			e.perms.roles[f] = permmodels.ResourceRoleOperator
			_, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(u), "connector", nil)
			return err
		}, 403, "You are not allowed to manage-members on pam-resource"},
		{"invalid role", func(e *env, f, u uuid.UUID) error {
			_, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(u), "custom", nil)
			return err
		}, 400, "Invalid resource role 'custom'. Expected: admin, operator, connector, auditor"},
		{"invalid expiry", func(e *env, f, u uuid.UUID) error {
			expiry := "soon"
			_, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(u), "connector", &expiry)
			return err
		}, 400, "Invalid expiry duration 'soon'"},
		{"non product member", func(e *env, f, _ uuid.UUID) error {
			_, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(e.user(true)), "connector", nil)
			return err
		}, 400, "Must be a PAM product member first"},
		{"live duplicate", func(e *env, f, u uuid.UUID) error {
			if _, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(u), "connector", nil); err != nil {
				return err
			}
			_, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(u), "connector", nil)
			return err
		}, 400, "User is already a member of this folder"},
		{"folder at its cap", func(e *env, f, u uuid.UUID) error {
			other := e.user(true)
			e.mustAdd(models.User(other), "member")
			if _, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(other), "connector", nil); err != nil {
				return err
			}
			e.capFolders(1)
			_, err := e.svc.AddFolderMember(ctx, e.admin, e.projectID, f, models.User(u), "connector", nil)
			return err
		}, 400, "This folder already has the maximum of 1 members. Remove members who no longer need access before adding another."},
	}
	for _, tc := range rejections {
		t.Run("rejects "+tc.name, func(t *testing.T) {
			e, f, u := setup(t)
			err := tc.run(e, f, u)
			assertErr(t, err, tc.status, tc.message)
			for _, m := range e.folderMembers(f) {
				if m.Subject == models.User(u) && tc.name != "live duplicate" {
					t.Fatal("rejected add created a membership")
				}
			}
		})
	}
}

func TestAccountMembers(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	f := e.folder()
	accountID := uuid.New()
	e.dir.accounts[accountID] = models.Account{ID: accountID, ProjectID: e.projectID, FolderID: &f}
	u := e.user(true)
	e.mustAdd(models.User(u), "member")

	_, err := e.svc.AddAccountMember(ctx, e.admin, e.projectID, accountID, models.User(u), "connector", nil)
	assertErr(t, err, 403, "You are not allowed to manage-members on pam-resource")

	e.perms.roles[f] = permmodels.ResourceRoleAdmin
	if _, err := e.svc.AddAccountMember(ctx, e.admin, e.projectID, accountID, models.User(u), "connector", nil); err != nil {
		t.Fatalf("folder admin manages account members: %v", err)
	}
	if _, err := e.svc.UpdateAccountMemberRole(ctx, e.admin, e.projectID, accountID, models.User(u), "auditor"); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.RemoveAccountMember(ctx, e.admin, e.projectID, accountID, models.User(u)); err != nil {
		t.Fatal(err)
	}
	if len(e.approvals.removed) != 0 {
		t.Fatal("account removal touched folder policies")
	}
	_, err = e.svc.RemoveAccountMember(ctx, e.admin, e.projectID, accountID, models.User(u))
	assertErr(t, err, 404, "User is not a member of this account")

	_, err = e.svc.ListAccountMembers(ctx, e.admin, "other-project", accountID)
	assertErr(t, err, 404, "Account with ID '"+accountID.String()+"' not found")
}
