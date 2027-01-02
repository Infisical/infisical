package models

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/permission/casl"
)

var (
	privilegeRules = []casl.Rule{{Action: casl.StringList{"read"}, Subject: casl.StringList{"secrets"}, ActionIsList: true}}
	privilegeStart = time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
)

func newPrivilege(t *testing.T, temporary TemporaryInput) *Privilege {
	t.Helper()
	privilege, err := NewPrivilege(NewPrivilegeInput{
		ProjectID: "p1", Holder: Actor{Kind: ActorUser, ID: uuid.New()}, Name: "extra", Rules: privilegeRules, Temporary: temporary,
	}, privilegeStart)
	if err != nil {
		t.Fatal(err)
	}
	return privilege
}

func TestNewPrivilege_PermanentIsAlwaysActive(t *testing.T) {
	privilege := newPrivilege(t, TemporaryInput{})
	record := privilege.Record()
	if record.IsTemporary || record.EndsAt != nil || record.TemporaryMode != nil {
		t.Errorf("got %+v", record)
	}
	if !privilege.IsActive(privilegeStart.AddDate(50, 0, 0)) || privilege.HasExpired(privilegeStart.AddDate(50, 0, 0)) {
		t.Error("expected a permanent privilege to stay active")
	}
	if rules, err := privilege.Rules(); err != nil || len(rules) != 1 {
		t.Errorf("got %v, %v", rules, err)
	}
}

func TestNewPrivilege_TemporaryEndsTheRangeAfterItsStart(t *testing.T) {
	privilege := newPrivilege(t, TemporaryInput{IsTemporary: true, Range: "1h", StartsAt: &privilegeStart})
	record := privilege.Record()
	end := privilegeStart.Add(time.Hour)
	if *record.TemporaryMode != "relative" || *record.TemporaryRange != "1h" || !record.EndsAt.Equal(end) {
		t.Errorf("got %+v", record)
	}
	if !privilege.IsActive(end.Add(-time.Second)) || privilege.IsActive(end) || !privilege.HasExpired(end) {
		t.Error("expected access to end at the end time")
	}
}

func TestNewPrivilege_RefusesTemporaryAccessWithoutAValidStartAndRange(t *testing.T) {
	for _, temporary := range []TemporaryInput{
		{IsTemporary: true, Range: "1h"},
		{IsTemporary: true, StartsAt: &privilegeStart},
		{IsTemporary: true, Range: "soon", StartsAt: &privilegeStart},
	} {
		_, err := NewPrivilege(NewPrivilegeInput{ProjectID: "p1", Holder: Actor{Kind: ActorUser, ID: uuid.New()}, Name: "x", Temporary: temporary}, privilegeStart)
		if err == nil || err.Error() != "Temporary mode expects start time and range" {
			t.Errorf("%+v: got %v", temporary, err)
		}
	}
}

func TestNewPrivilege_RefusesRulesThatTemplateAnythingButIdentityAttributes(t *testing.T) {
	rules := []casl.Rule{{Action: casl.StringList{"read"}, Subject: casl.StringList{"secrets"}, Conditions: map[string]any{"environment": "{{user.email}}"}}}
	_, err := NewPrivilege(NewPrivilegeInput{ProjectID: "p1", Holder: Actor{Kind: ActorUser, ID: uuid.New()}, Name: "x", Rules: rules}, privilegeStart)
	if err == nil || err.Error() != "Template sanitization failed: Additional Privilege Create" {
		t.Errorf("got %v", err)
	}
}

func TestChange_KeepsNameAndRulesLeftOut(t *testing.T) {
	privilege := newPrivilege(t, TemporaryInput{})
	before := privilege.Record()
	if err := privilege.Change(PrivilegeChanges{}); err != nil {
		t.Fatal(err)
	}
	if after := privilege.Record(); after.Name != before.Name || string(after.Permissions) != string(before.Permissions) {
		t.Errorf("got %+v", after)
	}

	temporary, hour := true, "1h"
	if err := privilege.Change(PrivilegeChanges{IsTemporary: &temporary, Range: &hour, StartsAt: &privilegeStart}); err != nil {
		t.Fatal(err)
	}
	if after := privilege.Record(); !after.IsTemporary || string(after.Permissions) != string(before.Permissions) {
		t.Errorf("expected the rules kept when turning temporary, got %+v", after)
	}
}

func TestChange_RecomputesTheEndFromTheStartItHolds(t *testing.T) {
	privilege := newPrivilege(t, TemporaryInput{IsTemporary: true, Range: "1h", StartsAt: &privilegeStart})
	day := "1d"
	if err := privilege.Change(PrivilegeChanges{Range: &day}); err != nil {
		t.Fatal(err)
	}
	if record := privilege.Record(); !record.EndsAt.Equal(privilegeStart.Add(24*time.Hour)) || !record.StartsAt.Equal(privilegeStart) {
		t.Errorf("got %+v", record)
	}
}

func TestChange_MakesATemporaryPrivilegePermanentAndActiveAgain(t *testing.T) {
	privilege := newPrivilege(t, TemporaryInput{IsTemporary: true, Range: "1h", StartsAt: &privilegeStart})
	later := privilegeStart.Add(48 * time.Hour)
	if privilege.IsActive(later) {
		t.Fatal("expected it expired")
	}
	permanent := false
	if err := privilege.Change(PrivilegeChanges{IsTemporary: &permanent}); err != nil {
		t.Fatal(err)
	}
	if !privilege.IsActive(later) || privilege.HasExpired(later) || privilege.Record().TemporaryRange == nil {
		t.Errorf("got %+v", privilege.Record())
	}
}

func TestChange_RefusedChangeLeavesThePrivilegeAsItWas(t *testing.T) {
	privilege := newPrivilege(t, TemporaryInput{})
	temporary, name := true, "renamed"
	if err := privilege.Change(PrivilegeChanges{Name: &name, IsTemporary: &temporary}); err == nil {
		t.Fatal("expected a refusal")
	}
	if record := privilege.Record(); record.Name != "extra" || record.IsTemporary {
		t.Errorf("got %+v", record)
	}
}

func TestIssuePrivilegeForGrant_StoresThePackedRulesAndWindowVerbatim(t *testing.T) {
	grant, user := uuid.New(), uuid.New()
	window := &Window{Range: "2h", StartsAt: privilegeStart, EndsAt: privilegeStart.Add(2 * time.Hour)}
	privilege := IssuePrivilegeForGrant(GrantPrivilegeInput{
		ProjectID: "p1", UserID: user, GrantID: grant, Name: "granted", PackedRules: []byte(`[["read","secrets"]]`), Window: window,
	}, privilegeStart)
	record := privilege.Record()
	if string(record.Permissions) != `[["read","secrets"]]` || *record.GrantID != grant || record.Holder.ID != user ||
		!record.IsTemporary || !record.EndsAt.Equal(window.EndsAt) || *record.TemporaryRange != "2h" {
		t.Errorf("got %+v", record)
	}
	if permanent := IssuePrivilegeForGrant(GrantPrivilegeInput{ProjectID: "p1", UserID: user, GrantID: grant, Name: "g"}, privilegeStart); permanent.Record().IsTemporary {
		t.Error("expected a grant without a window to be permanent")
	}
}
