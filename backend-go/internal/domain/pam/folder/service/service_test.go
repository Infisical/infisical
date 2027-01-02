package service_test

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/folder/models"
	"github.com/infisical/api/internal/domain/pam/folder/service"
	pamfoldertest "github.com/infisical/api/internal/domain/pam/folder/testing"
	permmodels "github.com/infisical/api/internal/domain/pam/permission/models"
	permservice "github.com/infisical/api/internal/domain/pam/permission/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// permissions grants the caller a fixed role per folder and per account.
type permissions struct {
	folders  map[uuid.UUID]permmodels.ResourceRole
	accounts map[string]permmodels.ResourceRole
}

func (p *permissions) GetPermission(_ context.Context, _ permservice.Caller, _, folderID, _ string) (*permmodels.Permission, error) {
	id, _ := uuid.Parse(folderID)
	role, ok := p.folders[id]
	if !ok {
		return permmodels.NoPermission(), nil
	}
	return permmodels.NewPermission(false, []permmodels.Membership{{
		ID: uuid.New(), IsActive: true, ResourceType: permmodels.ResourceFolder, ResourceID: folderID,
		Roles: []permmodels.RoleGrant{{Slug: string(role)}},
	}}, time.Now())
}

func (p *permissions) ResourceIDsWithActions(_ context.Context, _ permservice.Caller, _ string, filter permmodels.ActionFilter) (permservice.ResourceIDs, error) {
	var out permservice.ResourceIDs
	for id, role := range p.folders {
		if filter.Allows(string(role)) {
			out.FolderIDs = append(out.FolderIDs, id.String())
		}
	}
	for id, role := range p.accounts {
		if filter.Allows(string(role)) {
			out.AccountIDs = append(out.AccountIDs, id)
		}
	}
	return out, nil
}

type products struct{ admin, member bool }

func (p products) Verify(context.Context, *auth.Identity, string) (bool, error) {
	if !p.member {
		return false, errutil.Forbidden("not a project member")
	}
	return p.admin, nil
}

type orgAdmins struct{ admin bool }

func (o orgAdmins) IsOrgAdmin(context.Context, *auth.Identity) (bool, error) { return o.admin, nil }

type limits struct{ max *int }

func (l limits) AssertFolderWithin(_ context.Context, _ uuid.UUID, used func() (int, error)) error {
	if l.max == nil {
		return nil
	}
	n, err := used()
	if err != nil {
		return err
	}
	if n+1 > *l.max {
		return errutil.BadRequest("at cap").WithName("ResourceLimitExceeded")
	}
	return nil
}

type cleanup struct {
	deleted []uuid.UUID
	err     error
}

func (c *cleanup) FolderDeleted(_ context.Context, _ *pgtx.Tx, id uuid.UUID) error {
	c.deleted = append(c.deleted, id)
	return c.err
}

type notifier struct {
	notices chan service.AdminAccessNotice
}

func (n notifier) FolderAdminAccessIssued(_ context.Context, notice service.AdminAccessNotice) error {
	n.notices <- notice
	return nil
}

type events struct {
	audits, tracks []service.Event
}

func (e *events) Audit(_ context.Context, _ *auth.Identity, _ string, ev service.Event) {
	e.audits = append(e.audits, ev)
}
func (e *events) Track(_ context.Context, _ *auth.Identity, ev service.Event) {
	e.tracks = append(e.tracks, ev)
}

type env struct {
	store     *pamfoldertest.FakeStore
	deps      *service.Deps
	svc       *service.Service
	perms     *permissions
	cleanup   *cleanup
	events    *events
	notices   chan service.AdminAccessNotice
	orgID     uuid.UUID
	projectID string
	userID    uuid.UUID
	actor     *auth.Identity
}

func newEnv(t *testing.T) *env {
	st := pamfoldertest.NewFakeStore()
	orgID, projectID := st.NewPamProject(t)
	userID := st.NewUser(t)
	e := &env{
		store: st, orgID: orgID, projectID: projectID, userID: userID,
		perms:   &permissions{folders: map[uuid.UUID]permmodels.ResourceRole{}, accounts: map[string]permmodels.ResourceRole{}},
		cleanup: &cleanup{}, events: &events{}, notices: make(chan service.AdminAccessNotice, 1),
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: userID, OrgID: orgID, RootOrgID: orgID, AuthMode: auth.AuthModeJWT},
	}
	e.deps = &service.Deps{
		Tx:      pgtx.NewInMemoryRunner(service.Stores{Folders: st}, st.Snapshot),
		Folders: st, Products: products{admin: true, member: true}, Permissions: e.perms,
		OrgAdmins: orgAdmins{}, Limits: limits{}, Cleanup: e.cleanup, Notifier: notifier{e.notices}, Events: e.events,
	}
	e.svc = service.New(e.deps)
	return e
}

func (e *env) folder(t *testing.T, name string, role permmodels.ResourceRole) *models.Folder {
	t.Helper()
	f, err := e.store.Create(context.Background(), e.projectID, name, nil)
	if err != nil {
		t.Fatal(err)
	}
	if role != "" {
		e.perms.folders[f.ID] = role
	}
	return f
}

func assertErr(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || e.Name != name || e.Message != message {
		t.Fatalf("err = %#v, want %d %s %q", err, status, name, message)
	}
}

func ptr[T any](v T) *T { return &v }

var ctx = context.Background()

func TestCreate_MakesTheCreatorAdmin(t *testing.T) {
	e := newEnv(t)
	f, err := e.svc.Create(ctx, e.actor, e.projectID, service.CreateInput{Name: "prod", Description: ptr("databases")})
	if err != nil {
		t.Fatal(err)
	}
	if roles, active := e.store.MemberRoles(f.ID, e.userID); !active || !slices.Equal(roles, []string{"admin"}) {
		t.Fatalf("creator membership = %v %v", roles, active)
	}
	if len(e.events.audits) != 1 || e.events.audits[0].Kind != service.EventCreated || *e.events.audits[0].Description != "databases" {
		t.Fatalf("audits = %+v", e.events.audits)
	}
	if len(e.events.tracks) != 1 {
		t.Fatalf("tracks = %+v", e.events.tracks)
	}
}

func TestCreate_RefusesNonProductAdmin(t *testing.T) {
	e := newEnv(t)
	e.deps.Products = products{member: true}
	_, err := e.svc.Create(ctx, e.actor, e.projectID, service.CreateInput{Name: "prod"})
	assertErr(t, err, 403, "ForbiddenError", "Only PAM product admins can perform this action")
	if n, _ := e.store.CountInOrgTree(ctx, e.orgID); n != 0 || len(e.events.audits) != 0 {
		t.Fatalf("folders = %d, audits = %d", n, len(e.events.audits))
	}
}

func TestCreate_RefusesDuplicateNameWithoutAMembership(t *testing.T) {
	e := newEnv(t)
	existing := e.folder(t, "prod", "")
	_, err := e.svc.Create(ctx, e.actor, e.projectID, service.CreateInput{Name: "prod"})
	assertErr(t, err, 400, "BadRequest", `A folder named "prod" already exists`)
	if n, _ := e.store.CountInOrgTree(ctx, e.orgID); n != 1 || e.store.MemberCount(existing.ID) != 0 {
		t.Fatalf("folders = %d, members = %d", n, e.store.MemberCount(existing.ID))
	}
}

// Ports pam-folder-service.test.ts "PAM folder count cap".
func TestCreate_FolderCap(t *testing.T) {
	t.Run("creates while under the cap", func(t *testing.T) {
		e := newEnv(t)
		e.deps.Limits = limits{max: ptr(2)}
		e.folder(t, "one", "")
		if _, err := e.svc.Create(ctx, e.actor, e.projectID, service.CreateInput{Name: "two"}); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("refuses at the cap", func(t *testing.T) {
		e := newEnv(t)
		e.deps.Limits = limits{max: ptr(1)}
		e.folder(t, "one", "")
		_, err := e.svc.Create(ctx, e.actor, e.projectID, service.CreateInput{Name: "two"})
		assertErr(t, err, 400, "ResourceLimitExceeded", "at cap")
		if n, _ := e.store.CountInOrgTree(ctx, e.orgID); n != 1 {
			t.Fatalf("folders = %d", n)
		}
	})
	t.Run("no cap creates freely", func(t *testing.T) {
		e := newEnv(t)
		e.folder(t, "one", "")
		if _, err := e.svc.Create(ctx, e.actor, e.projectID, service.CreateInput{Name: "two"}); err != nil {
			t.Fatal(err)
		}
	})
}

func TestGet_ChecksPermissionBeforeLookup(t *testing.T) {
	e := newEnv(t)
	_, err := e.svc.Get(ctx, e.actor, e.projectID, uuid.New())
	assertErr(t, err, 403, "PermissionDenied", "You are not allowed to read-folder on pam-resource")
}

func TestGet_CountsAccounts(t *testing.T) {
	e := newEnv(t)
	f := e.folder(t, "prod", permmodels.ResourceRoleAuditor)
	e.store.AddAccount(t, e.projectID, f.ID, true)
	e.store.AddAccount(t, e.projectID, f.ID, false)
	got, err := e.svc.Get(ctx, e.actor, e.projectID, f.ID)
	if err != nil || got.AccountCount != 2 || got.Name != "prod" {
		t.Fatalf("got %+v, %v", got, err)
	}
}

func TestGet_RefusesFolderOfAnotherProject(t *testing.T) {
	e := newEnv(t)
	_, otherProject := e.store.NewPamProject(t)
	f, _ := e.store.Create(ctx, otherProject, "prod", nil)
	e.perms.folders[f.ID] = permmodels.ResourceRoleAdmin
	_, err := e.svc.Get(ctx, e.actor, e.projectID, f.ID)
	assertErr(t, err, 404, "NotFound", "Folder with ID '"+f.ID.String()+"' not found")
}

func TestPermissions_LooksUpBeforeCheckingPermission(t *testing.T) {
	e := newEnv(t)
	id := uuid.New()
	_, err := e.svc.Permissions(ctx, e.actor, e.projectID, id)
	assertErr(t, err, 404, "NotFound", "Folder with ID '"+id.String()+"' not found")

	f := e.folder(t, "prod", "")
	_, err = e.svc.Permissions(ctx, e.actor, e.projectID, f.ID)
	assertErr(t, err, 403, "PermissionDenied", "You are not allowed to read-folder on pam-resource")
}

func TestPermissions_MembershipsOnlyForMemberManagers(t *testing.T) {
	e := newEnv(t)
	operated := e.folder(t, "ops", permmodels.ResourceRoleOperator)
	managed := e.folder(t, "admin", permmodels.ResourceRoleAdmin)

	got, err := e.svc.Permissions(ctx, e.actor, e.projectID, operated.ID)
	if err != nil || len(got.Memberships) != 0 || len(got.Rules) == 0 {
		t.Fatalf("operator = %+v, %v", got, err)
	}
	got, err = e.svc.Permissions(ctx, e.actor, e.projectID, managed.ID)
	if err != nil || len(got.Memberships) != 1 {
		t.Fatalf("admin = %+v, %v", got, err)
	}
}

func TestUpdate_RefusesWithoutEditAndLeavesFolder(t *testing.T) {
	e := newEnv(t)
	f := e.folder(t, "prod", permmodels.ResourceRoleOperator)
	_, err := e.svc.Update(ctx, e.actor, e.projectID, f.ID, service.UpdateInput{Name: ptr("renamed")})
	assertErr(t, err, 403, "PermissionDenied", "You are not allowed to edit-folder on pam-resource")
	if got, _ := e.store.Find(ctx, f.ID); got.Name != "prod" {
		t.Fatalf("name = %s", got.Name)
	}
}

func TestUpdate_RenamesAndClearsDescription(t *testing.T) {
	e := newEnv(t)
	f, _ := e.store.Create(ctx, e.projectID, "prod", ptr("old"))
	e.perms.folders[f.ID] = permmodels.ResourceRoleAdmin
	got, err := e.svc.Update(ctx, e.actor, e.projectID, f.ID, service.UpdateInput{Name: ptr("renamed"), DescriptionSet: true})
	if err != nil || got.Name != "renamed" || got.Description != nil {
		t.Fatalf("got %+v, %v", got, err)
	}
	if ev := e.events.audits[0]; ev.Kind != service.EventUpdated || *ev.Name != "renamed" || ev.Description != nil {
		t.Fatalf("audit = %+v", ev)
	}
}

func TestUpdate_RefusesTakenName(t *testing.T) {
	e := newEnv(t)
	e.folder(t, "taken", "")
	f := e.folder(t, "prod", permmodels.ResourceRoleAdmin)
	_, err := e.svc.Update(ctx, e.actor, e.projectID, f.ID, service.UpdateInput{Name: ptr("taken")})
	assertErr(t, err, 400, "BadRequest", `A folder named "taken" already exists`)
	if got, _ := e.store.Find(ctx, f.ID); got.Name != "prod" {
		t.Fatalf("name = %s", got.Name)
	}
}

func TestDelete_RefusesFolderWithAccounts(t *testing.T) {
	e := newEnv(t)
	f := e.folder(t, "prod", permmodels.ResourceRoleAdmin)
	e.store.AddMember(t, e.orgID, e.projectID, f.ID, e.userID, "admin", true)
	e.store.AddAccount(t, e.projectID, f.ID, false)
	_, err := e.svc.Delete(ctx, e.actor, e.projectID, f.ID)
	assertErr(t, err, 400, "BadRequest", `Cannot delete folder "prod" because it contains 1 account(s)`)
	if got, _ := e.store.Find(ctx, f.ID); got == nil || e.store.MemberCount(f.ID) != 1 || len(e.cleanup.deleted) != 0 {
		t.Fatal("folder changed after a refused delete")
	}
}

func TestDelete_RefusesWithoutPermission(t *testing.T) {
	e := newEnv(t)
	f := e.folder(t, "prod", permmodels.ResourceRoleOperator)
	_, err := e.svc.Delete(ctx, e.actor, e.projectID, f.ID)
	assertErr(t, err, 403, "PermissionDenied", "You are not allowed to delete-folder on pam-resource")
	if got, _ := e.store.Find(ctx, f.ID); got == nil {
		t.Fatal("folder deleted")
	}
}

func TestDelete_RemovesMembershipsAndCleansUp(t *testing.T) {
	e := newEnv(t)
	f := e.folder(t, "prod", permmodels.ResourceRoleAdmin)
	e.store.AddMember(t, e.orgID, e.projectID, f.ID, e.userID, "admin", true)
	got, err := e.svc.Delete(ctx, e.actor, e.projectID, f.ID)
	if err != nil || got.ID != f.ID {
		t.Fatalf("got %+v, %v", got, err)
	}
	if left, _ := e.store.Find(ctx, f.ID); left != nil || e.store.MemberCount(f.ID) != 0 || !slices.Equal(e.cleanup.deleted, []uuid.UUID{f.ID}) {
		t.Fatal("folder, memberships or cleanup left behind")
	}
}

func TestDelete_RollsBackWhenCleanupFails(t *testing.T) {
	e := newEnv(t)
	f := e.folder(t, "prod", permmodels.ResourceRoleAdmin)
	e.store.AddMember(t, e.orgID, e.projectID, f.ID, e.userID, "admin", true)
	e.cleanup.err = errors.New("boom")
	if _, err := e.svc.Delete(ctx, e.actor, e.projectID, f.ID); err == nil {
		t.Fatal("delete succeeded")
	}
	if got, _ := e.store.Find(ctx, f.ID); got == nil || e.store.MemberCount(f.ID) != 1 || len(e.events.audits) != 0 {
		t.Fatal("failed delete was not rolled back")
	}
}

func names(folders []models.Listed) []string {
	var out []string
	for _, f := range folders {
		out = append(out, f.Name)
	}
	return out
}

func TestList_ShowsFoldersReachedByFolderOrAccountRoles(t *testing.T) {
	e := newEnv(t)
	e.folder(t, "b-folder-role", permmodels.ResourceRoleConnector)
	viaAccount := e.folder(t, "a-account-role", "")
	e.folder(t, "hidden", "")
	account := e.store.AddAccount(t, e.projectID, viaAccount.ID, true)
	e.perms.accounts[account] = permmodels.ResourceRoleConnector

	got, err := e.svc.List(ctx, e.actor, e.projectID, service.ListInput{})
	if err != nil || !slices.Equal(names(got), []string{"a-account-role", "b-folder-role"}) {
		t.Fatalf("got %v, %v", names(got), err)
	}
	if got[0].CallerAccess != nil {
		t.Fatal("callerAccess set without includeNonMemberFolders")
	}
}

func TestList_CreateAccountsFilterIgnoresAccountRoles(t *testing.T) {
	e := newEnv(t)
	e.folder(t, "managed", permmodels.ResourceRoleAdmin)
	viaAccount := e.folder(t, "account-admin", "")
	account := e.store.AddAccount(t, e.projectID, viaAccount.ID, true)
	e.perms.accounts[account] = permmodels.ResourceRoleAdmin

	got, err := e.svc.List(ctx, e.actor, e.projectID, service.ListInput{FilterByAction: ptr(permmodels.ActionCreateAccounts)})
	if err != nil || !slices.Equal(names(got), []string{"managed"}) {
		t.Fatalf("got %v, %v", names(got), err)
	}
}

func TestList_RefusesNonProductMember(t *testing.T) {
	e := newEnv(t)
	e.deps.Products = products{}
	_, err := e.svc.List(ctx, e.actor, e.projectID, service.ListInput{})
	assertErr(t, err, 403, "ForbiddenError", "not a project member")
}

func TestList_OrgAdminSeesNonMemberFolders(t *testing.T) {
	e := newEnv(t)
	e.deps.OrgAdmins = orgAdmins{admin: true}
	e.folder(t, "a-admin", permmodels.ResourceRoleAdmin)
	e.folder(t, "b-member", permmodels.ResourceRoleAuditor)
	e.folder(t, "c-none", "")

	got, err := e.svc.List(ctx, e.actor, e.projectID, service.ListInput{IncludeNonMemberFolders: true})
	if err != nil || len(got) != 3 {
		t.Fatalf("got %v, %v", names(got), err)
	}
	want := []models.CallerAccess{models.CallerAccessAdmin, models.CallerAccessMember, models.CallerAccessNone}
	for i, f := range got {
		if f.CallerAccess == nil || *f.CallerAccess != want[i] {
			t.Fatalf("%s callerAccess = %v, want %s", f.Name, f.CallerAccess, want[i])
		}
	}

	got, _ = e.svc.List(ctx, e.actor, e.projectID, service.ListInput{IncludeNonMemberFolders: true, FilterByAction: ptr(permmodels.ActionReadFolder)})
	if len(got) != 2 || got[0].CallerAccess != nil {
		t.Fatalf("filterByAction must disable non-member folders: %v", names(got))
	}
}

func TestList_NonMemberFoldersIgnoredForOthers(t *testing.T) {
	e := newEnv(t)
	e.folder(t, "none", "")
	got, _ := e.svc.List(ctx, e.actor, e.projectID, service.ListInput{IncludeNonMemberFolders: true})
	if len(got) != 0 {
		t.Fatalf("non org admin saw %v", names(got))
	}
	e.deps.OrgAdmins = orgAdmins{admin: true}
	e.actor.Actor = auth.ActorTypeIdentity
	got, _ = e.svc.List(ctx, e.actor, e.projectID, service.ListInput{IncludeNonMemberFolders: true})
	if len(got) != 0 {
		t.Fatalf("identity saw %v", names(got))
	}
}

func TestGrantAdminAccess_RefusesNonOrgAdminsAndIdentities(t *testing.T) {
	e := newEnv(t)
	f := e.folder(t, "prod", "")
	_, err := e.svc.GrantAdminAccess(ctx, e.actor, e.projectID, f.ID)
	assertErr(t, err, 403, "ForbiddenError", "Only organization admins can join a PAM folder as admin")

	e.deps.OrgAdmins = orgAdmins{admin: true}
	e.actor.Actor = auth.ActorTypeIdentity
	_, err = e.svc.GrantAdminAccess(ctx, e.actor, e.projectID, f.ID)
	assertErr(t, err, 403, "ForbiddenError", "Only organization admins can join a PAM folder as admin")
	if e.store.MemberCount(f.ID) != 0 || len(e.events.audits) != 0 {
		t.Fatal("refused join wrote a membership")
	}
}

func TestGrantAdminAccess_RefusesExistingAdmin(t *testing.T) {
	e := newEnv(t)
	e.deps.OrgAdmins = orgAdmins{admin: true}
	f := e.folder(t, "prod", permmodels.ResourceRoleAdmin)
	_, err := e.svc.GrantAdminAccess(ctx, e.actor, e.projectID, f.ID)
	assertErr(t, err, 409, "Conflict", `You're already an admin of folder "prod"`)

	// Admin through the stored membership only, as after a concurrent join.
	delete(e.perms.folders, f.ID)
	e.store.AddMember(t, e.orgID, e.projectID, f.ID, e.userID, "admin", true)
	_, err = e.svc.GrantAdminAccess(ctx, e.actor, e.projectID, f.ID)
	assertErr(t, err, 409, "Conflict", `You're already an admin of folder "prod"`)
}

func TestGrantAdminAccess_CreatesMembershipAndNotifiesOtherAdmins(t *testing.T) {
	e := newEnv(t)
	e.deps.OrgAdmins = orgAdmins{admin: true}
	f := e.folder(t, "prod", "")
	other := e.store.NewUser(t)
	e.store.AddMember(t, e.orgID, e.projectID, f.ID, other, "admin", true)

	got, err := e.svc.GrantAdminAccess(ctx, e.actor, e.projectID, f.ID)
	if err != nil || got.PreviousRole != nil || got.Member == nil {
		t.Fatalf("got %+v, %v", got, err)
	}
	if roles, active := e.store.MemberRoles(f.ID, e.userID); !active || !slices.Equal(roles, []string{"admin"}) {
		t.Fatalf("membership = %v %v", roles, active)
	}
	if ev := e.events.audits[0]; ev.Kind != service.EventOrgAdminAccess || ev.PreviousRole != nil {
		t.Fatalf("audit = %+v", ev)
	}
	select {
	case n := <-e.notices:
		if len(n.Recipients) != 1 || n.Recipients[0].UserID != other || n.FolderName != "prod" || n.ActorName != e.userID.String()+"@test.local" {
			t.Fatalf("notice = %+v", n)
		}
	case <-time.After(time.Second):
		t.Fatal("folder admins not notified")
	}
}

func TestGrantAdminAccess_ReplacesActiveRole(t *testing.T) {
	e := newEnv(t)
	e.deps.OrgAdmins = orgAdmins{admin: true}
	f := e.folder(t, "prod", permmodels.ResourceRoleOperator)
	e.store.AddMember(t, e.orgID, e.projectID, f.ID, e.userID, "operator", true)
	got, err := e.svc.GrantAdminAccess(ctx, e.actor, e.projectID, f.ID)
	if err != nil || got.PreviousRole == nil || *got.PreviousRole != "operator" {
		t.Fatalf("got %+v, %v", got, err)
	}
	if roles, _ := e.store.MemberRoles(f.ID, e.userID); !slices.Equal(roles, []string{"admin"}) {
		t.Fatalf("roles = %v", roles)
	}
}

func TestGrantAdminAccess_ActivatesInactiveMembership(t *testing.T) {
	e := newEnv(t)
	e.deps.OrgAdmins = orgAdmins{admin: true}
	f := e.folder(t, "prod", "")
	e.store.AddMember(t, e.orgID, e.projectID, f.ID, e.userID, "admin", false)
	got, err := e.svc.GrantAdminAccess(ctx, e.actor, e.projectID, f.ID)
	if err != nil || got.PreviousRole != nil {
		t.Fatalf("got %+v, %v", got, err)
	}
	if roles, active := e.store.MemberRoles(f.ID, e.userID); !active || !slices.Equal(roles, []string{"admin"}) {
		t.Fatalf("membership = %v %v", roles, active)
	}
}
