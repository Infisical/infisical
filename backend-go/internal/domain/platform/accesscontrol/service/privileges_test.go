package service

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontroltest "github.com/infisical/api/internal/domain/platform/accesscontrol/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type closedGrants struct {
	ids  []uuid.UUID
	fail error
}

func (c *closedGrants) CloseDeletedPrivilegeGrants(_ context.Context, _ *pgtx.Tx, grantIDs []uuid.UUID) error {
	if c.fail != nil {
		return c.fail
	}
	c.ids = append(c.ids, grantIDs...)
	return nil
}

func newPrivileges(closer DeletedGrantCloser) (*Privileges, *accesscontroltest.FakePrivileges, pgtx.Runner[PrivilegeStores]) {
	fake := accesscontroltest.NewFakePrivileges()
	runner := pgtx.NewInMemoryRunner(PrivilegeStores{Privileges: fake}, fake.Snapshot)
	return NewPrivileges(PrivilegesDeps{Privileges: fake, Runner: runner, DeletedGrants: closer}), fake, runner
}

var (
	privilegeHolder = models.Actor{Kind: models.ActorUser, ID: uuid.New()}
	atCap           = PrivilegeCountCap(func(used int) error {
		if used >= 1 {
			return errutil.BadRequest("privilege limit reached")
		}
		return nil
	})
)

func createPrivilege(t *testing.T, svc *Privileges, name string, temporary models.TemporaryInput) *models.Privilege {
	t.Helper()
	privilege, err := svc.Create(t.Context(), CreatePrivilegeInput{
		ProjectID: "p1", Holder: privilegeHolder, Name: name, Rules: readSecrets, Temporary: temporary,
	})
	if err != nil {
		t.Fatal(err)
	}
	return privilege
}

func expiredAccess() models.TemporaryInput {
	start := time.Now().Add(-48 * time.Hour)
	return models.TemporaryInput{IsTemporary: true, Range: "1h", StartsAt: &start}
}

func TestPrivilegesCreate_RefusesANameTheHolderAlreadyUses(t *testing.T) {
	svc, _, _ := newPrivileges(nil)
	createPrivilege(t, svc, "extra", models.TemporaryInput{})
	_, err := svc.Create(t.Context(), CreatePrivilegeInput{ProjectID: "p1", Holder: privilegeHolder, Name: "extra", Rules: readSecrets})
	wantError(t, err, http.StatusBadRequest, "Additional privilege with name extra exists")
	if listed, _ := svc.List(t.Context(), "p1", privilegeHolder); len(listed) != 1 {
		t.Errorf("got %d privileges", len(listed))
	}
}

func TestPrivilegesCreate_RefusesAtTheCapAndStoresNothing(t *testing.T) {
	svc, _, _ := newPrivileges(nil)
	createPrivilege(t, svc, "first", models.TemporaryInput{})
	_, err := svc.Create(t.Context(), CreatePrivilegeInput{ProjectID: "p1", Holder: privilegeHolder, Name: "second", Rules: readSecrets, CountCap: atCap})
	wantError(t, err, http.StatusBadRequest, "privilege limit reached")
	if listed, _ := svc.List(t.Context(), "p1", privilegeHolder); len(listed) != 1 {
		t.Errorf("got %d privileges", len(listed))
	}
}

func TestPrivilegesChange_KeepsRulesAWriteJustChanged(t *testing.T) {
	svc, _, _ := newPrivileges(nil)
	privilege := createPrivilege(t, svc, "extra", models.TemporaryInput{})
	editSecrets := []casl.Rule{{Action: casl.StringList{"edit"}, Subject: casl.StringList{"secrets"}, ActionIsList: true}}
	if _, err := svc.Change(t.Context(), "p1", privilegeHolder, privilege.ID(), models.PrivilegeChanges{Rules: editSecrets}, nil); err != nil {
		t.Fatal(err)
	}
	name := "renamed"
	renamed, err := svc.Change(t.Context(), "p1", privilegeHolder, privilege.ID(), models.PrivilegeChanges{Name: &name}, nil)
	if err != nil {
		t.Fatal(err)
	}
	rules, _ := renamed.Rules()
	if renamed.Name() != "renamed" || len(rules) != 1 || rules[0].Action[0] != "edit" {
		t.Errorf("got %q %v", renamed.Name(), rules)
	}
}

func TestPrivilegesChange_RefusesBringingAnExpiredPrivilegeBackAtTheCap(t *testing.T) {
	svc, _, _ := newPrivileges(nil)
	createPrivilege(t, svc, "active", models.TemporaryInput{})
	lapsed := createPrivilege(t, svc, "lapsed", expiredAccess())

	permanent := false
	_, err := svc.Change(t.Context(), "p1", privilegeHolder, lapsed.ID(), models.PrivilegeChanges{IsTemporary: &permanent}, atCap)
	wantError(t, err, http.StatusBadRequest, "privilege limit reached")
	if stored, _ := svc.Get(t.Context(), "p1", privilegeHolder, lapsed.ID()); !stored.Record().IsTemporary {
		t.Error("expected the refused change not to be stored")
	}
}

func TestPrivilegesChange_LetsAChangeThatLeavesItExpiredThroughAtTheCap(t *testing.T) {
	svc, _, _ := newPrivileges(nil)
	createPrivilege(t, svc, "active", models.TemporaryInput{})
	lapsed := createPrivilege(t, svc, "lapsed", expiredAccess())
	name := "still-lapsed"
	changed, err := svc.Change(t.Context(), "p1", privilegeHolder, lapsed.ID(), models.PrivilegeChanges{Name: &name}, atCap)
	if err != nil || changed.Name() != "still-lapsed" {
		t.Fatalf("got %v, %v", changed, err)
	}
}

func TestPrivilegesChange_DoesNotFindAnotherHoldersPrivilege(t *testing.T) {
	svc, _, _ := newPrivileges(nil)
	privilege := createPrivilege(t, svc, "extra", models.TemporaryInput{})
	other := models.Actor{Kind: models.ActorIdentity, ID: uuid.New()}
	_, err := svc.Change(t.Context(), "p1", other, privilege.ID(), models.PrivilegeChanges{}, nil)
	wantError(t, err, http.StatusNotFound, "Additional privilege with id "+privilege.ID().String()+" doesn't exist")
}

func grantPrivilege(t *testing.T, svc *Privileges, runner pgtx.Runner[PrivilegeStores]) (*models.Privilege, uuid.UUID) {
	t.Helper()
	grantID := uuid.New()
	var granted *models.Privilege
	err := runner.Run(t.Context(), func(ctx context.Context, _ PrivilegeStores, tx *pgtx.Tx) error {
		var err error
		granted, err = svc.CreateForGrant(ctx, tx, models.GrantPrivilegeInput{
			ProjectID: "p1", UserID: privilegeHolder.ID, GrantID: grantID, Name: "granted", PackedRules: []byte(`[["read","secrets"]]`),
		})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return granted, grantID
}

func TestPrivilegesDelete_ReportsTheGrantBehindADeletedPrivilege(t *testing.T) {
	closer := &closedGrants{}
	svc, _, runner := newPrivileges(closer)
	granted, grantID := grantPrivilege(t, svc, runner)
	if _, err := svc.Delete(t.Context(), "p1", privilegeHolder, granted.ID()); err != nil {
		t.Fatal(err)
	}
	if len(closer.ids) != 1 || closer.ids[0] != grantID {
		t.Errorf("got %v", closer.ids)
	}
}

func TestPrivilegesDelete_ReportsNothingForAPrivilegeNoGrantCreated(t *testing.T) {
	closer := &closedGrants{}
	svc, _, _ := newPrivileges(closer)
	privilege := createPrivilege(t, svc, "extra", models.TemporaryInput{})
	deleted, err := svc.Delete(t.Context(), "p1", privilegeHolder, privilege.ID())
	if err != nil || deleted.ID() != privilege.ID() || len(closer.ids) != 0 {
		t.Fatalf("got %v, %v, %v", deleted, err, closer.ids)
	}
	if found, _ := svc.FindByID(t.Context(), privilege.ID()); found != nil {
		t.Error("expected the privilege gone")
	}
}

func TestPrivilegesDelete_KeepsThePrivilegeWhenClosingItsGrantFails(t *testing.T) {
	closeFailed := errors.New("approvals unavailable")
	svc, _, runner := newPrivileges(&closedGrants{fail: closeFailed})
	granted, _ := grantPrivilege(t, svc, runner)
	if _, err := svc.Delete(t.Context(), "p1", privilegeHolder, granted.ID()); !errors.Is(err, closeFailed) {
		t.Fatalf("got %v", err)
	}
	if found, _ := svc.FindByID(t.Context(), granted.ID()); found == nil {
		t.Error("expected the privilege kept")
	}
}

func TestPrivilegesDelete_RefusesAGrantedPrivilegeWhenNothingClosesGrants(t *testing.T) {
	svc, _, runner := newPrivileges(nil)
	granted, _ := grantPrivilege(t, svc, runner)
	if _, err := svc.Delete(t.Context(), "p1", privilegeHolder, granted.ID()); err == nil {
		t.Fatal("expected a refusal")
	}
	if found, _ := svc.FindByID(t.Context(), granted.ID()); found == nil {
		t.Error("expected the privilege kept")
	}
}

func TestPrivilegesCreateForGrant_StoresThePackedRulesWithTheGrant(t *testing.T) {
	svc, _, runner := newPrivileges(nil)
	granted, grantID := grantPrivilege(t, svc, runner)
	stored, _ := svc.FindByID(t.Context(), granted.ID())
	if stored == nil || string(stored.Record().Permissions) != `[["read","secrets"]]` || *stored.GrantID() != grantID {
		t.Errorf("got %+v", stored)
	}
}

func TestPrivilegesCreateForGrant_RollsBackWithTheCallersTransaction(t *testing.T) {
	svc, _, runner := newPrivileges(nil)
	var id uuid.UUID
	failed := errors.New("grant failed")
	err := runner.Run(t.Context(), func(ctx context.Context, _ PrivilegeStores, tx *pgtx.Tx) error {
		granted, err := svc.CreateForGrant(ctx, tx, models.GrantPrivilegeInput{ProjectID: "p1", UserID: privilegeHolder.ID, GrantID: uuid.New(), Name: "granted"})
		if err != nil {
			return err
		}
		id = granted.ID()
		return failed
	})
	if !errors.Is(err, failed) {
		t.Fatalf("got %v", err)
	}
	if found, _ := svc.FindByID(t.Context(), id); found != nil {
		t.Error("expected the privilege rolled back")
	}
}
