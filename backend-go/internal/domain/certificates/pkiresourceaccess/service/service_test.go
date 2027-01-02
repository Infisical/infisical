package service_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/models"
	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/service"
	"github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/store"
	pkiresourceaccesstest "github.com/infisical/api/internal/domain/certificates/pkiresourceaccess/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// hookStore fails inserts on demand, to play a concurrent grant.
type hookStore struct {
	*pkiresourceaccesstest.FakeStore
	insertErr error
}

// hookRunner commits a concurrent change just before the transaction starts, after the service read the Admins.
type hookRunner struct {
	pgtx.Runner[store.Store]
	beforeTx func()
}

func (r *hookRunner) Run(ctx context.Context, work func(ctx context.Context, st store.Store, tx *pgtx.Tx) error) error {
	if r.beforeTx != nil {
		hook := r.beforeTx
		r.beforeTx = nil
		hook()
	}
	return r.Runner.Run(ctx, work)
}

func (h *hookStore) InsertMembership(ctx context.Context, scope models.Scope, kind models.MemberKind, actorID uuid.UUID, role models.Role) (*models.Membership, error) {
	if h.insertErr != nil {
		return nil, h.insertErr
	}
	return h.FakeStore.InsertMembership(ctx, scope, kind, actorID, role)
}

type fakeDirectory struct{}

func (fakeDirectory) Details(_ context.Context, kind models.MemberKind, ids []uuid.UUID) (map[uuid.UUID]models.Details, error) {
	found := map[uuid.UUID]models.Details{}
	for _, id := range ids {
		name := "name-" + id.String()[:8]
		found[id] = models.Details{Kind: kind, Name: &name, Slug: "slug"}
	}
	return found, nil
}

type fakeEvents struct{ removed []uuid.UUID }

func (e *fakeEvents) MembershipRemoved(_ context.Context, _ *pgtx.Tx, _ models.Scope, removed models.Membership) error {
	e.removed = append(e.removed, removed.ID)
	return nil
}

type env struct {
	store   *hookStore
	runner  *hookRunner
	events  *fakeEvents
	svc     *service.Service
	org     uuid.UUID
	project string
	caID    string
	admin   uuid.UUID // Product Admin
	member  uuid.UUID // Product member with no resource role
}

var permanent = func(role string) models.RoleAssignment { return models.RoleAssignment{Role: role} }

func newEnv(t *testing.T) *env {
	t.Helper()
	fake := pkiresourceaccesstest.NewFakeStore()
	e := &env{store: &hookStore{FakeStore: fake}, events: &fakeEvents{}, org: uuid.New(), project: uuid.NewString()}
	e.runner = &hookRunner{Runner: pgtx.NewInMemoryRunner[store.Store](e.store, fake.Snapshot)}
	e.svc = service.New(context.Background(), nil, &service.Deps{
		Store: e.store, Tx: e.runner,
		Directory: fakeDirectory{}, Events: e.events,
	})
	e.caID = fake.AddResource(e.project, models.CertificateAuthority, "root-ca")
	e.admin = e.user(permanent("admin"))
	e.member = e.user(permanent("member"))
	return e
}

// user adds an active org member holding the given Certificate Manager role.
func (e *env) user(role models.RoleAssignment) uuid.UUID {
	id := uuid.New()
	e.store.AddOrgMember(e.org, models.MemberUser, id, true)
	e.store.AddProjectMember(e.org, e.project, models.MemberUser, id, role)
	return id
}

func (e *env) actor(id uuid.UUID) *auth.Identity {
	return &auth.Identity{Actor: auth.ActorTypeUser, ActorID: id, OrgID: e.org, AuthMode: auth.AuthModeJWT}
}

func (e *env) scope() models.Scope {
	return models.Scope{OrgID: e.org, ProjectID: e.project, ResourceType: models.CertificateAuthority, ResourceID: e.caID}
}

func (e *env) grant(t *testing.T, kind models.MemberKind, target uuid.UUID, role models.Role) *service.Change {
	t.Helper()
	change, err := e.svc.GrantAccess(context.Background(), e.actor(e.admin), e.scope(), service.GrantInput{Kind: kind, ActorID: target, Role: role})
	if err != nil {
		t.Fatalf("grant: %v", err)
	}
	return change
}

func wantError(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) {
		t.Fatalf("err = %v, want %d %s", err, status, message)
	}
	if e.Status != status || (name != "" && e.Name != name) || !strings.Contains(e.Message, message) {
		t.Fatalf("err = %d %s %q, want %d %s %q", e.Status, e.Name, e.Message, status, name, message)
	}
}

func TestProductAdminAddsThemselvesThenCannotRemoveTheLastAdmin(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	change := e.grant(t, models.MemberUser, e.admin, models.RoleAdmin)
	if change.ResourceName != "root-ca" || change.Grant.Role != models.RoleAdmin {
		t.Fatalf("change = %+v", change)
	}

	_, err := e.svc.RevokeAccess(ctx, e.actor(e.admin), e.scope(), change.Grant.Membership.ID)
	wantError(t, err, 400, "BadRequest", "At least one Admin must remain on this certificate authority.")
	_, err = e.svc.UpdateAccess(ctx, e.actor(e.admin), e.scope(), change.Grant.Membership.ID, models.RoleOperator)
	wantError(t, err, 400, "BadRequest", "At least one Admin must remain on this certificate authority.")

	grants := e.store.Grants(e.scope())
	if len(grants) != 1 || grants[0].ActiveRole(time.Now()) != models.RoleAdmin || len(e.events.removed) != 0 {
		t.Fatalf("state changed: %+v", grants)
	}

	roster, err := e.svc.ListAccess(ctx, e.actor(e.admin), e.scope())
	if err != nil {
		t.Fatal(err)
	}
	if roster.AdminCount != 1 || !roster.Grants[0].CountsAsAdmin || !roster.Capabilities.CanManageAccess || !roster.Capabilities.IsProjectAdmin || !roster.Capabilities.CanDelete {
		t.Fatalf("roster = %+v", roster)
	}
}

func TestGrantsMachineIdentitiesAndGroups(t *testing.T) {
	e := newEnv(t)
	identity, group := uuid.New(), uuid.New()
	e.store.AddOrgMember(e.org, models.MemberIdentity, identity, true)
	e.store.AddProjectMember(e.org, e.project, models.MemberIdentity, identity, permanent("member"))
	e.store.AddOrgMember(e.org, models.MemberGroup, group, true)
	e.store.AddProjectMember(e.org, e.project, models.MemberGroup, group, permanent("member"))

	op := e.grant(t, models.MemberIdentity, identity, models.RoleOperator)
	admin := e.grant(t, models.MemberGroup, group, models.RoleAdmin)
	if op.Grant.Membership.Kind != models.MemberIdentity || op.Grant.Role != models.RoleOperator || op.Grant.Details == nil {
		t.Fatalf("identity grant = %+v", op.Grant)
	}
	if admin.Grant.Membership.Kind != models.MemberGroup || admin.Grant.Role != models.RoleAdmin {
		t.Fatalf("group grant = %+v", admin.Grant)
	}
	if admin.Grant.TargetLabel() != *admin.Grant.Details.Name {
		t.Fatalf("target label = %q", admin.Grant.TargetLabel())
	}
	roster, err := e.svc.ListAccess(context.Background(), e.actor(e.admin), e.scope())
	if err != nil || len(roster.Grants) != 2 || roster.AdminCount != 1 {
		t.Fatalf("roster = %+v, %v", roster, err)
	}
}

func TestRefusesManageAccessFromMemberWithReadOrOperator(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	operator := e.user(permanent("member"))
	e.grant(t, models.MemberUser, operator, models.RoleOperator)
	target := e.user(permanent("member"))

	for _, actor := range []uuid.UUID{e.member, operator} {
		_, err := e.svc.GrantAccess(ctx, e.actor(actor), e.scope(), service.GrantInput{Kind: models.MemberUser, ActorID: target, Role: models.RoleAdmin})
		wantError(t, err, 403, "PermissionDenied", "You need Admin access on certificate authority 'root-ca' to manage who has access to it.")
	}
	if len(e.store.Grants(e.scope())) != 1 {
		t.Fatal("state changed")
	}

	roster, err := e.svc.ListAccess(ctx, e.actor(operator), e.scope())
	if err != nil {
		t.Fatal(err)
	}
	if c := roster.Capabilities; !c.CanRead || !c.CanEdit || c.CanDelete || c.CanManageAccess || c.IsProjectAdmin {
		t.Fatalf("operator capabilities = %+v", c)
	}
}

func TestRefusesActorsOutsideCertificateManager(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	noAccess := e.user(permanent("no-access"))
	_, err := e.svc.ListAccess(ctx, e.actor(noAccess), e.scope())
	wantError(t, err, 403, "PermissionDenied", "You are not a member of Certificate Manager.")
	_, err = e.svc.ListMyRoles(ctx, e.actor(noAccess), e.project, models.CertificateAuthority)
	wantError(t, err, 403, "PermissionDenied", "You are not a member of Certificate Manager.")
}

func TestNotFoundForCrossProjectOrUnknownResource(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	other := e.store.AddResource(uuid.NewString(), models.CertificateAuthority, "elsewhere")
	for _, id := range []string{other, uuid.NewString()} {
		sc := e.scope()
		sc.ResourceID = id
		_, err := e.svc.ListAccess(ctx, e.actor(e.admin), sc)
		wantError(t, err, 404, "NotFound", "Certificate authority with ID '"+id+"' not found.")
	}
	sc := e.scope()
	sc.ResourceType, sc.ResourceID = models.CertificateProfile, uuid.NewString()
	_, err := e.svc.ListAccess(ctx, e.actor(e.admin), sc)
	wantError(t, err, 404, "NotFound", "certificate profile with ID '"+sc.ResourceID+"' not found.")
	_, err = e.svc.UpdateAccess(ctx, e.actor(e.admin), e.scope(), uuid.New(), models.RoleAdmin)
	wantError(t, err, 404, "NotFound", "Access grant with ID")
}

func TestRefusesSecondDirectGrant(t *testing.T) {
	e := newEnv(t)
	e.grant(t, models.MemberUser, e.member, models.RoleOperator)
	_, err := e.svc.GrantAccess(context.Background(), e.actor(e.admin), e.scope(), service.GrantInput{Kind: models.MemberUser, ActorID: e.member, Role: models.RoleAdmin})
	wantError(t, err, 400, "BadRequest", "This member already has direct access to this certificate authority. Use PATCH to update their role.")

	e.store.insertErr = store.ErrAlreadyGranted
	other := e.user(permanent("member"))
	_, err = e.svc.GrantAccess(context.Background(), e.actor(e.admin), e.scope(), service.GrantInput{Kind: models.MemberUser, ActorID: other, Role: models.RoleAdmin})
	wantError(t, err, 400, "BadRequest", "This member already has direct access to this certificate authority.")
	if len(e.store.Grants(e.scope())) != 1 {
		t.Fatal("state changed")
	}
}

func TestTargetStates(t *testing.T) {
	past, future := time.Now().Add(-2*time.Hour), time.Now().Add(time.Hour)
	earlier := past.Add(-time.Hour)
	noLiveRole := "This user has no active Certificate Manager role (they aren't in Certificate Manager, their temporary role expired, or their only role is No Access), so access was not granted. Give them an active Certificate Manager role under Access Control, then assign them to this certificate authority."
	notInOrg := "The target member is not an active member of this organization, so access was not granted."
	cases := []struct {
		state      string
		seed       func(e *env) uuid.UUID
		refusal    string
		countsLive bool
	}{
		{"user with a permanent Product role", func(e *env) uuid.UUID { return e.user(permanent("member")) }, "", true},
		{"user with an unexpired temporary Product role", func(e *env) uuid.UUID {
			return e.user(models.RoleAssignment{Role: "member", IsTemporary: true, Start: &past, End: &future})
		}, "", true},
		{"user whose temporary Product role expired", func(e *env) uuid.UUID {
			return e.user(models.RoleAssignment{Role: "member", IsTemporary: true, Start: &earlier, End: &past})
		}, noLiveRole, false},
		{"user whose only Product role is No Access", func(e *env) uuid.UUID { return e.user(permanent("no-access")) }, noLiveRole, false},
		{"user in the Product only through a group", func(e *env) uuid.UUID {
			id, group := uuid.New(), uuid.New()
			e.store.AddOrgMember(e.org, models.MemberUser, id, true)
			e.store.AddGroupMember(group, id)
			e.store.AddProjectMember(e.org, e.project, models.MemberGroup, group, permanent("member"))
			return id
		}, "", true},
		{"user whose org membership is deactivated", func(e *env) uuid.UUID {
			id := uuid.New()
			e.store.AddOrgMember(e.org, models.MemberUser, id, false)
			e.store.AddProjectMember(e.org, e.project, models.MemberUser, id, permanent("member"))
			return id
		}, notInOrg, false},
		{"user removed from the org", func(e *env) uuid.UUID {
			id := uuid.New()
			e.store.AddProjectMember(e.org, e.project, models.MemberUser, id, permanent("member"))
			return id
		}, notInOrg, false},
	}
	for _, tc := range cases {
		t.Run(tc.state+" may be granted", func(t *testing.T) {
			e := newEnv(t)
			target := tc.seed(e)
			_, err := e.svc.GrantAccess(context.Background(), e.actor(e.admin), e.scope(), service.GrantInput{Kind: models.MemberUser, ActorID: target, Role: models.RoleAdmin})
			if tc.refusal == "" {
				if err != nil {
					t.Fatalf("grant: %v", err)
				}
				return
			}
			wantError(t, err, 400, "BadRequest", tc.refusal)
			if len(e.store.Grants(e.scope())) != 0 {
				t.Fatal("state changed")
			}
		})
		t.Run(tc.state+" counts as an Admin", func(t *testing.T) {
			e := newEnv(t)
			target := tc.seed(e)
			targetRow := e.store.AddResourceMember(e.scope(), models.MemberUser, target, true, permanent("admin"))
			own := e.grant(t, models.MemberUser, e.admin, models.RoleAdmin)
			roster, err := e.svc.ListAccess(context.Background(), e.actor(e.admin), e.scope())
			if err != nil {
				t.Fatal(err)
			}
			for _, g := range roster.Grants {
				if g.Membership.ID == targetRow && g.CountsAsAdmin != tc.countsLive {
					t.Fatalf("countsAsAdmin = %v, want %v", g.CountsAsAdmin, tc.countsLive)
				}
			}
			_, err = e.svc.RevokeAccess(context.Background(), e.actor(e.admin), e.scope(), own.Grant.Membership.ID)
			if tc.countsLive {
				if err != nil {
					t.Fatalf("revoke own with another live Admin: %v", err)
				}
				return
			}
			wantError(t, err, 400, "BadRequest", "At least one Admin must remain")
		})
	}
}

func TestRefusesGroupNotInCertificateManager(t *testing.T) {
	e := newEnv(t)
	group := uuid.New()
	e.store.AddOrgMember(e.org, models.MemberGroup, group, true)
	_, err := e.svc.GrantAccess(context.Background(), e.actor(e.admin), e.scope(), service.GrantInput{Kind: models.MemberGroup, ActorID: group, Role: models.RoleOperator})
	wantError(t, err, 400, "BadRequest", "This group has no active Certificate Manager role (it isn't in Certificate Manager, its temporary role expired, or its only role is No Access), so access was not granted. Give it an active Certificate Manager role under Access Control, then assign it to this certificate authority.")

	outside := uuid.New()
	_, err = e.svc.GrantAccess(context.Background(), e.actor(e.admin), e.scope(), service.GrantInput{Kind: models.MemberGroup, ActorID: outside, Role: models.RoleOperator})
	wantError(t, err, 400, "BadRequest", "The target group does not belong to this organization, so access was not granted.")
}

func TestNormalizesUppercaseResourceID(t *testing.T) {
	e := newEnv(t)
	upper := service.ResourceScope(e.actor(e.admin), e.project, models.CertificateAuthority, strings.ToUpper(e.caID))
	if upper.ResourceID != e.caID {
		t.Fatalf("resource id = %s", upper.ResourceID)
	}
	if _, err := e.svc.GrantAccess(context.Background(), e.actor(e.admin), upper, service.GrantInput{Kind: models.MemberUser, ActorID: e.member, Role: models.RoleOperator}); err != nil {
		t.Fatal(err)
	}
	if len(e.store.Grants(e.scope())) != 1 {
		t.Fatal("grant not stored under the lowercased id")
	}
}

func TestLastAdminDuringConcurrentHandoff(t *testing.T) {
	arrange := func(t *testing.T) (*env, uuid.UUID) {
		e := newEnv(t)
		adminA := e.store.AddResourceMember(e.scope(), models.MemberUser, e.admin, true, permanent("admin"))
		operatorB := e.store.AddResourceMember(e.scope(), models.MemberUser, e.member, true, permanent("operator"))
		e.runner.beforeTx = func() {
			_ = e.store.ReplaceRole(context.Background(), operatorB, models.RoleAdmin)
			_ = e.store.DeleteMembership(context.Background(), adminA)
		}
		return e, operatorB
	}
	rolesOf := func(e *env, id uuid.UUID) models.Role {
		m, _ := e.store.FindMembership(context.Background(), e.scope(), id)
		return m.ActiveRole(time.Now())
	}

	t.Run("refuses removing an Admin promoted after the Admins were read", func(t *testing.T) {
		e, b := arrange(t)
		_, err := e.svc.RevokeAccess(context.Background(), e.actor(e.admin), e.scope(), b)
		wantError(t, err, 400, "BadRequest", "At least one Admin must remain")
		if rolesOf(e, b) != models.RoleAdmin {
			t.Fatal("state changed")
		}
	})
	t.Run("refuses demoting an Admin promoted after the Admins were read", func(t *testing.T) {
		e, b := arrange(t)
		_, err := e.svc.UpdateAccess(context.Background(), e.actor(e.admin), e.scope(), b, models.RoleOperator)
		wantError(t, err, 400, "BadRequest", "At least one Admin must remain")
		if rolesOf(e, b) != models.RoleAdmin {
			t.Fatal("state changed")
		}
	})
}

func TestLastAdminWhoCannotAct(t *testing.T) {
	arrange := func(t *testing.T) (*env, uuid.UUID) {
		e := newEnv(t)
		noAccess := e.user(permanent("no-access"))
		return e, e.store.AddResourceMember(e.scope(), models.MemberUser, noAccess, true, permanent("admin"))
	}
	t.Run("a Product Admin may remove it", func(t *testing.T) {
		e, row := arrange(t)
		revoked, err := e.svc.RevokeAccess(context.Background(), e.actor(e.admin), e.scope(), row)
		if err != nil || revoked.Membership.ID != row {
			t.Fatalf("revoke = %+v, %v", revoked, err)
		}
		if len(e.store.Grants(e.scope())) != 0 || len(e.events.removed) != 1 || e.events.removed[0] != row {
			t.Fatalf("grants = %+v, events = %+v", e.store.Grants(e.scope()), e.events.removed)
		}
	})
	t.Run("a Product Admin may demote it", func(t *testing.T) {
		e, row := arrange(t)
		change, err := e.svc.UpdateAccess(context.Background(), e.actor(e.admin), e.scope(), row, models.RoleOperator)
		if err != nil || change.Grant.Role != models.RoleOperator {
			t.Fatalf("update = %+v, %v", change, err)
		}
	})
}

func TestListMyRoles(t *testing.T) {
	e := newEnv(t)
	second := e.store.AddResource(e.project, models.CertificateAuthority, "second")
	group := uuid.New()
	e.store.AddGroupMember(group, e.member)
	e.store.AddResourceMember(e.scope(), models.MemberUser, e.member, true, permanent("operator"))
	e.store.AddResourceMember(e.scope(), models.MemberGroup, group, true, permanent("admin"))
	secondScope := e.scope()
	secondScope.ResourceID = second
	e.store.AddResourceMember(secondScope, models.MemberUser, e.member, true, permanent("operator"))

	roles, err := e.svc.ListMyRoles(context.Background(), e.actor(e.member), e.project, models.CertificateAuthority)
	if err != nil {
		t.Fatal(err)
	}
	if roles.IsProjectAdmin || len(roles.RolesByResourceID) != 2 || roles.RolesByResourceID[e.caID] != models.RoleAdmin || roles.RolesByResourceID[second] != models.RoleOperator {
		t.Fatalf("roles = %+v", roles)
	}
	admin, _ := e.svc.ListMyRoles(context.Background(), e.actor(e.admin), e.project, models.CertificateAuthority)
	if !admin.IsProjectAdmin || len(admin.RolesByResourceID) != 0 {
		t.Fatalf("admin roles = %+v", admin)
	}
}
