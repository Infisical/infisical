package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/accounttemplate/models"
	"github.com/infisical/api/internal/domain/pam/accounttemplate/service"
	"github.com/infisical/api/internal/domain/pam/accounttemplate/store"
	accounttemplatetest "github.com/infisical/api/internal/domain/pam/accounttemplate/testing"
	"github.com/infisical/api/internal/domain/pam/accounttype"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/limits"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const projectID = "pam-project"

type fakeProjects struct{}

func (fakeProjects) PamProjectID(context.Context, *auth.Identity) (string, error) {
	return projectID, nil
}

type fakeMembership struct {
	member, admin bool
}

func (m *fakeMembership) AssertMember(context.Context, *auth.Identity, string) error {
	if !m.member {
		return errutil.Forbidden("not a member")
	}
	return nil
}

func (m *fakeMembership) IsProductAdmin(ctx context.Context, a *auth.Identity, p string) (bool, error) {
	if err := m.AssertMember(ctx, a, p); err != nil {
		return false, err
	}
	return m.admin, nil
}

type planLimits map[string]int

func (p planLimits) ResourceLimit(limit string) (int, bool) { v, ok := p[limit]; return v, ok }

type fakeLimits struct{ plan planLimits }

func (l fakeLimits) Resources(context.Context, uuid.UUID) limits.Limits {
	return limits.ForPlan(true, l.plan)
}

type fakeAttachments struct{ gatewayErr error }

func (a fakeAttachments) ValidateGateway(context.Context, *auth.Identity, *uuid.UUID, *uuid.UUID, *uuid.UUID) error {
	return a.gatewayErr
}
func (fakeAttachments) ValidateRecordingConnection(context.Context, *auth.Identity, *uuid.UUID) error {
	return nil
}
func (fakeAttachments) ValidateRecordingStorage(context.Context, *auth.Identity, *uuid.UUID, json.RawMessage) (*string, error) {
	return nil, nil
}

type fakePolicies struct{}

func (fakePolicies) Validate(_ context.Context, _ *auth.Identity, _ accounttype.Type, p, _ json.RawMessage) (json.RawMessage, error) {
	return p, nil
}
func (fakePolicies) Defaults(accounttype.Type) json.RawMessage { return nil }

type env struct {
	svc        *service.Service
	store      *accounttemplatetest.FakeStore
	membership *fakeMembership
	limits     planLimits
	attach     *fakeAttachments
	actor      *auth.Identity
}

func newEnv(t *testing.T) *env {
	t.Helper()
	e := &env{
		store: accounttemplatetest.NewFakeStore(), membership: &fakeMembership{member: true, admin: true},
		limits: planLimits{}, attach: &fakeAttachments{},
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New(), RootOrgID: uuid.New()},
	}
	e.svc = service.New(t.Context(), nil, &service.Deps{
		Store:       e.store,
		Tx:          pgtx.NewInMemoryRunner(service.Stores{Templates: e.store}, e.store.Snapshot),
		Projects:    fakeProjects{},
		Membership:  e.membership,
		Limits:      fakeLimits{plan: e.limits},
		Attachments: e.attach,
		Policies:    fakePolicies{},
	})
	return e
}

func (e *env) create(t *testing.T, name string, typ accounttype.Type, settings string) *models.Template {
	t.Helper()
	in := service.CreateInput{Name: name, Type: typ}
	if settings != "" {
		in.Settings = json.RawMessage(settings)
	}
	w, err := e.svc.Create(t.Context(), e.actor, &in)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	return w.Template
}

func assertStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) {
		t.Fatalf("want *errutil.Error %d, got %v", status, err)
	}
	if e.Status != status || (message != "" && e.Message != message) {
		t.Fatalf("got %d %q, want %d %q", e.Status, e.Message, status, message)
	}
}

func (e *env) count(t *testing.T) int {
	items, err := e.store.ListByProject(t.Context(), projectID, store.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	return len(items)
}

func TestCreate_SeedsHeartbeatAndMasking(t *testing.T) {
	e := newEnv(t)
	tpl := e.create(t, "ssh-admins", accounttype.SSH, "")
	var settings map[string]any
	if err := json.Unmarshal(tpl.RawSettings(), &settings); err != nil {
		t.Fatal(err)
	}
	hb := settings["heartbeat"].(map[string]any)
	if hb["enabled"] != true || hb["intervalSeconds"] != float64(86400) || settings["sessionLogMaskingBuiltInDetection"] != true {
		t.Fatalf("settings = %s", tpl.RawSettings())
	}
	explicit := e.create(t, "quiet", accounttype.SSH, `{"heartbeat":{"enabled":false,"intervalSeconds":null},"sessionLogMaskingBuiltInDetection":false}`)
	if s := explicit.Settings(); s.Heartbeat.Enabled {
		t.Fatalf("explicit heartbeat overwritten: %s", explicit.RawSettings())
	}
}

func TestCreate_RequiresProductAdmin(t *testing.T) {
	e := newEnv(t)
	e.membership.admin = false
	_, err := e.svc.Create(t.Context(), e.actor, &service.CreateInput{Name: "x", Type: accounttype.SSH})
	assertStatus(t, err, http.StatusForbidden, "Only PAM product admins can perform this action")
	if e.count(t) != 0 {
		t.Fatal("template created")
	}
}

func TestCreate_DuplicateName(t *testing.T) {
	e := newEnv(t)
	e.create(t, "dup", accounttype.SSH, "")
	_, err := e.svc.Create(t.Context(), e.actor, &service.CreateInput{Name: "dup", Type: accounttype.Postgres})
	assertStatus(t, err, http.StatusBadRequest, `An account template named "dup" already exists in this project`)
	if e.count(t) != 1 {
		t.Fatal("state changed")
	}
}

func TestCreate_ResourceLimit(t *testing.T) {
	e := newEnv(t)
	e.limits[service.LimitTemplatesPerOrg] = 2
	e.store.SetOrgTreeCount(2)
	_, err := e.svc.Create(t.Context(), e.actor, &service.CreateInput{Name: "over", Type: accounttype.SSH})
	assertStatus(t, err, http.StatusBadRequest,
		"Your organization already has the maximum of 2 PAM account templates. Delete templates you no longer use before creating another.")
	if e.count(t) != 0 {
		t.Fatal("state changed")
	}
}

func TestCreate_RotationRules(t *testing.T) {
	e := newEnv(t)
	cases := []struct {
		typ      accounttype.Type
		settings string
		message  string
	}{
		{accounttype.SSH, `{"rotation":{"enabled":true,"intervalSeconds":3600}}`,
			"Credential rotation is only supported for PostgreSQL, CockroachDB, MySQL, Microsoft SQL Server, Oracle Database, Windows, Windows AD accounts"},
		{accounttype.Postgres, `{"passwordRequirements":{"allowedSymbols":"';"}}`,
			"Allowed symbols may only include: !@#$%^&*()-_=+[]{}|:,.<>/~"},
		{accounttype.OracleDB, `{"passwordRequirements":{"length":31}}`,
			"Oracle passwords are limited to 30 characters, so a template cannot request a longer one"},
	}
	for _, c := range cases {
		_, err := e.svc.Create(t.Context(), e.actor, &service.CreateInput{Name: "r", Type: c.typ, Settings: json.RawMessage(c.settings)})
		assertStatus(t, err, http.StatusBadRequest, c.message)
	}
	if e.count(t) != 0 {
		t.Fatal("state changed")
	}
}

func TestCreate_GatewayRejectionLeavesNoTemplate(t *testing.T) {
	e := newEnv(t)
	e.attach.gatewayErr = errutil.NotFound("Gateway not found in your organization")
	gw := uuid.New()
	_, err := e.svc.Create(t.Context(), e.actor, &service.CreateInput{Name: "g", Type: accounttype.SSH, GatewayID: &gw})
	assertStatus(t, err, http.StatusNotFound, "Gateway not found in your organization")
	if e.count(t) != 0 {
		t.Fatal("state changed")
	}
}

func TestGet_OtherProjectIsNotFound(t *testing.T) {
	e := newEnv(t)
	foreign, err := e.store.Create(t.Context(), accounttemplatetest.NewTemplate(t, "other-project", "f", accounttype.SSH))
	if err != nil {
		t.Fatal(err)
	}
	_, err = e.svc.Get(t.Context(), e.actor, foreign.ID())
	assertStatus(t, err, http.StatusNotFound, "Account template with ID '"+foreign.ID().String()+"' not found")
}

func TestGet_RotationImpactOnlyForRotatableTypes(t *testing.T) {
	e := newEnv(t)
	pg := e.create(t, "pg", accounttype.Postgres, "")
	ssh := e.create(t, "ssh", accounttype.SSH, "")
	stats := models.Stats{AccountCount: 3, RotationImpact: models.RotationImpact{WillRotate: 2, NeedsRotationAccount: 1}}
	e.store.SetStats(pg.ID(), stats)
	e.store.SetStats(ssh.ID(), stats)
	d, err := e.svc.Get(t.Context(), e.actor, pg.ID())
	if err != nil || d.AccountCount != 3 || d.RotationImpact.WillRotate != 2 || d.RotationImpact.NeedsRotationAccount != 1 {
		t.Fatalf("pg detail %+v %v", d, err)
	}
	d, err = e.svc.Get(t.Context(), e.actor, ssh.ID())
	if err != nil || d.AccountCount != 3 || d.RotationImpact != (models.RotationImpact{}) {
		t.Fatalf("ssh detail %+v %v", d, err)
	}
}

func TestGet_RequiresMembership(t *testing.T) {
	e := newEnv(t)
	tpl := e.create(t, "pg", accounttype.Postgres, "")
	e.membership.member = false
	_, err := e.svc.Get(t.Context(), e.actor, tpl.ID())
	assertStatus(t, err, http.StatusForbidden, "")
}

func TestUpdate_ReschedulesOnlyWhenIntervalsChange(t *testing.T) {
	e := newEnv(t)
	tpl := e.create(t, "pg", accounttype.Postgres, `{"rotation":{"enabled":true,"intervalSeconds":7200}}`)

	rename := "renamed"
	if _, err := e.svc.Update(t.Context(), e.actor, &service.UpdateInput{ID: tpl.ID(), Change: models.Change{Name: &rename}}); err != nil {
		t.Fatal(err)
	}
	if len(e.store.Rescheduled) != 0 {
		t.Fatalf("rename rescheduled: %+v", e.store.Rescheduled)
	}

	same := json.RawMessage(`{"rotation":{"enabled":true,"intervalSeconds":7200},"heartbeat":{"enabled":true,"intervalSeconds":86400}}`)
	if _, err := e.svc.Update(t.Context(), e.actor, &service.UpdateInput{ID: tpl.ID(), Change: models.Change{Settings: same}}); err != nil {
		t.Fatal(err)
	}
	want := []accounttemplatetest.Reschedule{{TemplateID: tpl.ID(), Kind: "rotation"}, {TemplateID: tpl.ID(), Kind: "heartbeat"}}
	if len(e.store.Rescheduled) != 2 || e.store.Rescheduled[0] != want[0] || e.store.Rescheduled[1] != want[1] {
		t.Fatalf("same intervals: %+v", e.store.Rescheduled)
	}

	changed := json.RawMessage(`{"rotation":{"enabled":true,"intervalSeconds":10800},"heartbeat":{"enabled":true,"intervalSeconds":3600}}`)
	if _, err := e.svc.Update(t.Context(), e.actor, &service.UpdateInput{ID: tpl.ID(), Change: models.Change{Settings: changed}}); err != nil {
		t.Fatal(err)
	}
	got := e.store.Rescheduled[2:]
	if len(got) != 2 || !got[0].All || !got[1].All {
		t.Fatalf("changed intervals: %+v", got)
	}
}

func TestUpdate_NotFoundAndForbiddenLeaveStateUnchanged(t *testing.T) {
	e := newEnv(t)
	tpl := e.create(t, "pg", accounttype.Postgres, "")
	name := "new-name"

	missing := uuid.New()
	_, err := e.svc.Update(t.Context(), e.actor, &service.UpdateInput{ID: missing, Change: models.Change{Name: &name}})
	assertStatus(t, err, http.StatusNotFound, "Account template with ID '"+missing.String()+"' not found")

	e.membership.admin = false
	_, err = e.svc.Update(t.Context(), e.actor, &service.UpdateInput{ID: tpl.ID(), Change: models.Change{Name: &name}})
	assertStatus(t, err, http.StatusForbidden, "Only PAM product admins can perform this action")

	got, _ := e.store.FindByID(t.Context(), tpl.ID())
	if got.Name() != "pg" {
		t.Fatalf("name changed to %q", got.Name())
	}
}

func TestUpdate_RecordingOverridesMustFitNewBackend(t *testing.T) {
	e := newEnv(t)
	tpl := e.create(t, "pg", accounttype.Postgres, "")
	e.store.SetRecordingOverrideApps(tpl.ID(), []string{"azure-blob-storage", "aws"})
	settings := json.RawMessage(`{"recordingStorageBackend":"aws-s3"}`)
	_, err := e.svc.Update(t.Context(), e.actor, &service.UpdateInput{ID: tpl.ID(), Change: models.Change{Settings: settings}})
	assertStatus(t, err, http.StatusBadRequest,
		"1 account on this template uses its own recording connection, which can't store recordings in S3. Remove its recording connection override first.")
	got, _ := e.store.FindByID(t.Context(), tpl.ID())
	if got.Settings().RecordingStorageBackend != models.RecordingPostgres {
		t.Fatal("settings changed")
	}
}

func TestDelete_RefusesTemplateInUse(t *testing.T) {
	e := newEnv(t)
	tpl := e.create(t, "pg", accounttype.Postgres, "")
	e.store.SetStats(tpl.ID(), models.Stats{AccountCount: 2})
	_, err := e.svc.Delete(t.Context(), e.actor, tpl.ID())
	assertStatus(t, err, http.StatusBadRequest, `Cannot delete template "pg" because 2 account(s) still reference it`)
	if got, _ := e.store.FindByID(t.Context(), tpl.ID()); got == nil {
		t.Fatal("deleted")
	}
	e.store.SetStats(tpl.ID(), models.Stats{})
	deleted, err := e.svc.Delete(t.Context(), e.actor, tpl.ID())
	if err != nil || deleted.ID() != tpl.ID() {
		t.Fatalf("delete: %v %v", deleted, err)
	}
}

func TestList_HidesUnknownTypesKeepsDeferred(t *testing.T) {
	e := newEnv(t)
	e.create(t, "snow", accounttype.Snowflake, "")
	rec := accounttemplatetest.NewTemplate(t, projectID, "legacy", accounttype.SSH).Record()
	rec.Type = "retired-type"
	if _, err := e.store.Create(t.Context(), models.Restore(&rec)); err != nil {
		t.Fatal(err)
	}
	items, err := e.svc.List(t.Context(), e.actor, store.Filter{})
	if err != nil || len(items) != 1 || items[0].Template.Name() != "snow" {
		t.Fatalf("list: %+v %v", items, err)
	}
}
