package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretscanning/finding/models"
	"github.com/infisical/api/internal/domain/secretscanning/finding/service"
	findingstore "github.com/infisical/api/internal/domain/secretscanning/finding/store"
	findingtest "github.com/infisical/api/internal/domain/secretscanning/finding/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fixture struct {
	svc      *service.Service
	store    *findingtest.FakeStore
	actor    *auth.Identity
	project  string
	finding  uuid.UUID
	location uuid.UUID
	denied   map[service.Action]bool
	checked  []service.Action
	plan     bool
}

type permission struct{ f *fixture }

func (p permission) AssertFindings(_ context.Context, _ *auth.Identity, projectID string, action service.Action) error {
	p.f.checked = append(p.f.checked, action)
	if projectID != p.f.project || p.f.denied[action] {
		return errutil.Forbidden("denied")
	}
	return nil
}

type plan struct{ f *fixture }

func (p plan) HasSecretScanning(context.Context, string) bool { return p.f.plan }

type projects struct{ f *fixture }

func (p projects) RequestProjectID(_ context.Context, _ *auth.Identity, explicit, _ string) (string, error) {
	if explicit != "" && explicit != p.f.project {
		return "", errutil.NotFound("Secret Scanning project with ID '%s' not found in this organization", explicit)
	}
	return p.f.project, nil
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	ctx := t.Context()
	s := findingtest.NewFakeStore()
	f := &fixture{store: s, project: uuid.NewString(), denied: map[service.Action]bool{}, plan: true,
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}}
	ds, _ := s.DataSource(ctx, f.project, "ds", "github")
	r, _ := s.Resource(ctx, ds, "repo")
	scan, _ := s.Scan(ctx, r)
	f.finding, _ = s.Finding(ctx, findingtest.FindingSeed{ResourceID: r, ScanID: scan, Rule: "aws", Status: models.StatusUnresolved,
		LastDetectedAt: time.Now(), Details: json.RawMessage(`{}`)})
	f.location, _ = s.Location(ctx, findingtest.LocationSeed{FindingID: f.finding, ResourceID: r, ScanID: scan, Fingerprint: "fp", CreatedAt: time.Now()})
	f.svc = service.New(ctx, slog.New(slog.DiscardHandler), &service.Deps{
		Store: s, Tx: pgtx.NewInMemoryRunner[findingstore.Store](s, s.Snapshot), Permission: permission{f}, Plan: plan{f}, Projects: projects{f},
	})
	return f
}

func status(err error) int {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Status
	}
	return 0
}

func ptr(s string) *string { return &s }

func TestListAndCountNeedReadPermissionButNoPlan(t *testing.T) {
	f := newFixture(t)
	f.plan = false
	_, found, total, err := f.svc.List(t.Context(), f.actor, service.ProjectRef{}, models.ListFilter{Limit: 100, Descending: true})
	if err != nil || total != 1 || found[0].ID != f.finding {
		t.Fatalf("List = %v %d %v", found, total, err)
	}
	_, n, err := f.svc.UnresolvedCount(t.Context(), f.actor, service.ProjectRef{})
	if err != nil || n != 1 {
		t.Fatalf("UnresolvedCount = %d %v", n, err)
	}
	f.denied[service.ActionRead] = true
	if _, _, _, err := f.svc.List(t.Context(), f.actor, service.ProjectRef{}, models.ListFilter{Limit: 100}); status(err) != 403 {
		t.Fatalf("List err = %v", err)
	}
	if _, _, err := f.svc.UnresolvedCount(t.Context(), f.actor, service.ProjectRef{}); status(err) != 403 {
		t.Fatalf("count err = %v", err)
	}
}

func TestListLocationsLooksUpTheFindingBeforeThePermission(t *testing.T) {
	f := newFixture(t)
	_, _, _, err := f.svc.ListLocations(t.Context(), f.actor, uuid.NewString(), models.LocationFilter{Limit: 100})
	if status(err) != 404 || len(f.checked) != 0 {
		t.Fatalf("missing finding: err = %v, checked = %v", err, f.checked)
	}
	finding, locations, total, err := f.svc.ListLocations(t.Context(), f.actor, f.finding.String(), models.LocationFilter{Limit: 100})
	if err != nil || finding.ID != f.finding || total != 1 || locations[0].ID != f.location {
		t.Fatalf("ListLocations = %v %v %d %v", finding, locations, total, err)
	}
}

func TestUpdateResolvesAndRecordsTheTriage(t *testing.T) {
	f := newFixture(t)
	updated, err := f.svc.Update(t.Context(), f.actor, f.finding.String(),
		models.Triage{Status: ptr(models.StatusResolved), TriageCommentSet: true, TriageComment: ptr("rotated")})
	if err != nil {
		t.Fatal(err)
	}
	got := updated.Finding
	if got.Status != models.StatusResolved || *got.TriageComment != "rotated" || got.ResolvedAt == nil || got.TriagedAt == nil ||
		*got.TriagedByUserID != f.actor.ActorID || *updated.PreviousStatus != models.StatusUnresolved || updated.ProjectID != f.project {
		t.Fatalf("updated = %+v", updated)
	}
	reopened, err := f.svc.Update(t.Context(), f.actor, f.finding.String(), models.Triage{Status: ptr(models.StatusUnresolved)})
	if err != nil || reopened.Finding.ResolvedAt != nil || *reopened.Finding.TriageComment != "rotated" {
		t.Fatalf("reopened = %+v %v", reopened, err)
	}
}

func TestUpdateWithoutChangeKeepsTriageFields(t *testing.T) {
	f := newFixture(t)
	updated, err := f.svc.Update(t.Context(), f.actor, f.finding.String(), models.Triage{Status: ptr(models.StatusUnresolved)})
	if err != nil || updated.PreviousStatus != nil || updated.Finding.TriagedAt != nil || updated.Finding.ResolvedAt != nil {
		t.Fatalf("no-op update = %+v %v", updated, err)
	}
}

func TestUpdateByMachineIdentityLeavesTriagedByEmpty(t *testing.T) {
	f := newFixture(t)
	f.actor.Actor = auth.ActorTypeIdentity
	updated, err := f.svc.Update(t.Context(), f.actor, f.finding.String(), models.Triage{TriageCommentSet: true})
	if err != nil || updated.Finding.TriagedAt == nil || updated.Finding.TriagedByUserID != nil {
		t.Fatalf("identity update = %+v %v", updated, err)
	}
}

func TestUpdateRejectionsLeaveTheFindingUnchanged(t *testing.T) {
	cases := []struct {
		name      string
		setup     func(f *fixture)
		findingID func(f *fixture) string
		status    int
	}{
		{name: "no plan", setup: func(f *fixture) { f.plan = false }, status: 400},
		{name: "no update permission", setup: func(f *fixture) { f.denied[service.ActionUpdate] = true }, status: 403},
		{name: "unknown finding", setup: func(*fixture) {}, findingID: func(*fixture) string { return uuid.NewString() }, status: 404},
		{name: "malformed id", setup: func(*fixture) {}, findingID: func(*fixture) string { return "not-a-uuid" }, status: 404},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			tc.setup(f)
			id := f.finding.String()
			if tc.findingID != nil {
				id = tc.findingID(f)
			}
			_, err := f.svc.Update(t.Context(), f.actor, id, models.Triage{Status: ptr(models.StatusResolved)})
			if status(err) != tc.status {
				t.Fatalf("err = %v, want %d", err, tc.status)
			}
			stored, _ := f.store.Get(f.finding)
			if stored.Status != models.StatusUnresolved || stored.TriagedAt != nil {
				t.Fatalf("finding changed: %+v", stored)
			}
		})
	}
}

func TestUpdateChecksThePlanBeforeTheFinding(t *testing.T) {
	f := newFixture(t)
	f.plan = false
	_, err := f.svc.Update(t.Context(), f.actor, uuid.NewString(), models.Triage{})
	if status(err) != 400 || len(f.checked) != 0 {
		t.Fatalf("err = %v, checked = %v", err, f.checked)
	}
}
