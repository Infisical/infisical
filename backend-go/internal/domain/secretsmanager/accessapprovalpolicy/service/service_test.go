package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/service"
	"github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/store"
	accessapprovalpolicytest "github.com/infisical/api/internal/domain/secretsmanager/accessapprovalpolicy/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// linkedApprovals stands in for the approvals policy store, mirroring each write into the access policy fake
// the way the Postgres store reads the same rows back.
type linkedApprovals struct {
	mu       sync.Mutex
	fake     *accessapprovalpolicytest.FakeStore
	policies map[string]*approvalmodels.Policy
	now      time.Time
}

func (l *linkedApprovals) snapshot() func() {
	l.mu.Lock()
	saved := maps.Clone(l.policies)
	l.mu.Unlock()
	return func() { l.mu.Lock(); l.policies = saved; l.mu.Unlock() }
}

func (l *linkedApprovals) FindByIDForUpdate(_ context.Context, id string) (*approvalmodels.Policy, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.policies[id], nil
}

func (l *linkedApprovals) Create(_ context.Context, p *approvalmodels.Policy) (*approvalmodels.Policy, error) {
	l.mu.Lock()
	l.policies[p.ID()] = p
	l.mu.Unlock()
	rec := p.Record()
	return p, l.fake.Seed(context.Background(), models.PolicyRecord{ID: uuid.MustParse(rec.ID), Name: rec.Name, ProjectID: rec.ProjectID,
		OrganizationID: uuid.MustParse(rec.OrganizationID), EnforcementLevel: string(rec.EnforcementLevel), Constraints: envelope(rec.Constraints),
		CreatedAt: l.now, UpdatedAt: l.now, Steps: toSteps(rec.Steps), Bypassers: toReviewers(rec.Bypassers)})
}

func (l *linkedApprovals) Save(_ context.Context, p *approvalmodels.Policy) (*approvalmodels.Policy, error) {
	l.mu.Lock()
	l.policies[p.ID()] = p
	l.mu.Unlock()
	rec := p.Record()
	l.fake.Update(uuid.MustParse(rec.ID), func(r *models.PolicyRecord) {
		r.Name, r.EnforcementLevel, r.Constraints = rec.Name, string(rec.EnforcementLevel), envelope(rec.Constraints)
		r.Steps, r.Bypassers = toSteps(rec.Steps), toReviewers(rec.Bypassers)
	})
	return p, nil
}

func toSteps(in []approvalmodels.PolicyStep) []models.Step {
	out := make([]models.Step, len(in))
	for i, s := range in {
		out[i] = models.Step{StepNumber: i + 1, RequiredApprovals: s.RequiredApprovals, Approvers: toReviewers(s.Approvers)}
	}
	return out
}

func toReviewers(in []approvalmodels.Approver) []models.Approver {
	out := make([]models.Approver, len(in))
	for i, a := range in {
		t := models.ApproverUser
		if a.IsGroup() {
			t = models.ApproverGroup
		}
		out[i] = models.Approver{Type: t, ID: a.ID}
	}
	return out
}

func envelope(raw json.RawMessage) json.RawMessage {
	out, _ := json.Marshal(map[string]any{"version": 1, "constraints": raw})
	return out
}

type world struct {
	projectID  string
	orgID      uuid.UUID
	envs       []models.Environment
	planAllows bool
	usernames  map[string]string
	members    []string
	groups     []string
	limit      *int
	counts     map[uuid.UUID]int
	deleted    []string
	grants     []string
	privileges []string
	alerts     []string
	resnapshot []string
	member     bool
	allowed    map[service.Action]bool
}

func (w *world) Resolve(context.Context, *auth.Identity, string) (service.Checker, error) {
	if !w.member {
		return nil, errutil.Forbidden("not a member")
	}
	return w, nil
}

func (w *world) Assert(a service.Action) error {
	if !w.allowed[a] {
		return errutil.Forbidden("You are not allowed to %s on secret-approval", a).WithName("PermissionDenied")
	}
	return nil
}

func (w *world) FindBySlug(_ context.Context, orgID uuid.UUID, slug string) (*service.Project, error) {
	if slug != "proj" || orgID != w.orgID {
		return nil, nil
	}
	return &service.Project{ID: w.projectID, OrgID: w.orgID.String()}, nil
}

func (w *world) FindBySlugs(_ context.Context, _ string, slugs []string) ([]models.Environment, error) {
	var out []models.Environment
	for _, e := range w.envs {
		for _, s := range slugs {
			if e.Slug == s {
				out = append(out, e)
			}
		}
	}
	return out, nil
}

func (w *world) AllowsSecretApproval(context.Context, string) (bool, error) { return w.planAllows, nil }

func (w *world) IDsByUsername(_ context.Context, names []string) (map[string]string, error) {
	out := map[string]string{}
	for _, n := range names {
		if id, ok := w.usernames[n]; ok {
			out[n] = id
		}
	}
	return out, nil
}

func (w *world) IDsInOrg(_ context.Context, _ string, ids []string) ([]string, error) {
	var out []string
	for _, id := range ids {
		for _, g := range w.groups {
			if g == id {
				out = append(out, id)
			}
		}
	}
	return out, nil
}

func (w *world) EffectiveMembers(_ context.Context, _, _ string, users, groups []string) ([]string, []string, error) {
	var u, g []string
	for _, id := range users {
		for _, m := range w.members {
			if m == id {
				u = append(u, id)
			}
		}
	}
	for _, id := range groups {
		for _, m := range w.groups {
			if m == id {
				g = append(g, id)
			}
		}
	}
	return u, g, nil
}

func (w *world) PoliciesPerEnvironmentCapped(context.Context, string) bool { return w.limit != nil }

func (w *world) AssertPoliciesPerEnvironment(_ context.Context, _ string, used int, describe func(int) string) error {
	if used+1 > *w.limit {
		return errutil.BadRequest("%s", describe(*w.limit))
	}
	return nil
}

func (w *world) CountPoliciesByEnvIDs(_ context.Context, ids []uuid.UUID) (map[uuid.UUID]int, error) {
	return w.counts, nil
}

func (w *world) LockPolicy(context.Context, *pgtx.Tx, string) (bool, error) { return true, nil }

func (w *world) DeletePolicy(_ context.Context, _ *pgtx.Tx, id string, _ *string) ([]string, error) {
	w.deleted = append(w.deleted, id)
	return w.grants, nil
}

func (w *world) DeleteByGrantIDs(_ context.Context, _ *pgtx.Tx, ids []string) error {
	w.privileges = append(w.privileges, ids...)
	return nil
}

func (w *world) DeleteForPolicy(_ context.Context, _ *pgtx.Tx, id string) error {
	w.alerts = append(w.alerts, id)
	return nil
}

func (w *world) Resnapshot(_ context.Context, _ *pgtx.Tx, id string) error {
	w.resnapshot = append(w.resnapshot, id)
	return nil
}

type fixture struct {
	svc   *service.Service
	fake  *accessapprovalpolicytest.FakeStore
	world *world
	actor *auth.Identity
	user  string
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	fake := accessapprovalpolicytest.NewFakeStore()
	w := &world{projectID: uuid.NewString(), orgID: uuid.New(), planAllows: true, usernames: map[string]string{}, member: true,
		allowed: map[service.Action]bool{service.ActionRead: true, service.ActionCreate: true, service.ActionEdit: true, service.ActionDelete: true}}
	w.envs = []models.Environment{{ID: uuid.New(), Name: "Development", Slug: "dev"}, {ID: uuid.New(), Name: "Staging", Slug: "staging"}}
	for _, e := range w.envs {
		fake.AddEnvironment(e)
	}
	user := uuid.NewString()
	w.members, w.usernames["jane"] = []string{user}, user
	approvals := &linkedApprovals{fake: fake, policies: map[string]*approvalmodels.Policy{}, now: time.Unix(1700000000, 0)}
	stores := service.Stores{Policies: fake, Approvals: approvals, Counts: w}
	svc := service.New(context.Background(), nil, &service.Deps{
		Policies: fake, Tx: pgtx.NewInMemoryRunner(stores, func() func() {
			a, b := fake.Snapshot(), approvals.snapshot()
			return func() { a(); b() }
		}),
		Lifecycle: w, Privileges: w, Alerts: w, PendingSteps: w, Permissions: w, Projects: w, Environments: w, Plans: w,
		Users: w, Groups: w, Members: w, Limits: w,
	})
	return &fixture{svc: svc, fake: fake, world: w, actor: &auth.Identity{OrgID: w.orgID}, user: user}
}

func (fx *fixture) all(t *testing.T) []*models.Policy {
	t.Helper()
	out, err := fx.fake.Find(context.Background(), store.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func (fx *fixture) create(t *testing.T, in *service.CreateInput) *models.Policy {
	t.Helper()
	p, err := fx.svc.Create(context.Background(), fx.actor, in)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	return p
}

func (fx *fixture) validCreate() *service.CreateInput {
	return &service.CreateInput{ProjectSlug: "proj", Name: "p", SecretPath: "/app", Environment: "dev", Approvals: 1,
		EnforcementLevel: approvalmodels.EnforcementHard, Approvers: []service.ApproverInput{{Type: models.ApproverUser, ID: fx.user, Sequence: 1}}}
}

func wantErr(t *testing.T, err error, status int, msg string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || (msg != "" && e.Message != msg) {
		t.Fatalf("want %d %q, got %v", status, msg, err)
	}
}

func ptr[T any](v T) *T { return &v }

func TestCreate(t *testing.T) {
	fx := newFixture(t)
	group := uuid.NewString()
	fx.world.groups = []string{group}
	in := fx.validCreate()
	in.Environment, in.Environments = "", []string{"dev", "staging"}
	in.Approvers = append(in.Approvers, service.ApproverInput{Type: models.ApproverGroup, ID: group, Sequence: 2},
		service.ApproverInput{Type: models.ApproverUser, Username: "jane", Sequence: 1})
	in.ApprovalsRequired = []service.StepApprovals{{StepNumber: 2, NumberOfApprovals: 3}}
	in.Bypassers = []service.ApproverInput{{Type: models.ApproverUser, Username: "jane"}, {Type: models.ApproverGroup, ID: group}}
	in.MaxTimePeriod, in.RequireJustification = ptr("1h"), ptr(true)
	p := fx.create(t, in)
	rec := p.Record()
	c := p.Constraints()
	if p.SecretPath() != "/app" || len(p.Environments()) != 2 || !c.AllowedSelfApprovals || !c.RequireJustification || *c.MaxTimePeriod != "1h" {
		t.Fatalf("policy %+v constraints %+v", rec, c)
	}
	if len(rec.Steps) != 2 || len(rec.Steps[0].Approvers) != 1 || rec.Steps[0].RequiredApprovals != 1 || rec.Steps[1].RequiredApprovals != 3 ||
		len(rec.Bypassers) != 2 {
		t.Fatalf("steps %+v bypassers %+v", rec.Steps, rec.Bypassers)
	}
}

func TestCreate_Rejections(t *testing.T) {
	cases := []struct {
		name   string
		change func(fx *fixture, in *service.CreateInput)
		status int
		msg    string
	}{
		{"unknown project", func(_ *fixture, in *service.CreateInput) { in.ProjectSlug = "nope" }, http.StatusNotFound, "Project with slug 'nope' not found"},
		{"no permission", func(fx *fixture, _ *service.CreateInput) { fx.world.allowed[service.ActionCreate] = false }, http.StatusForbidden, ""},
		{"plan", func(fx *fixture, _ *service.CreateInput) { fx.world.planAllows = false }, http.StatusBadRequest,
			"Failed to create access approval policy due to plan restriction. Upgrade plan to create access approval policy."},
		{"no env", func(_ *fixture, in *service.CreateInput) { in.Environment = "" }, http.StatusBadRequest, "Must provide either environment or environments"},
		{"missing env", func(_ *fixture, in *service.CreateInput) { in.Environment = "prod" }, http.StatusNotFound, "One or more environments not found: prod"},
		{"no approvers", func(_ *fixture, in *service.CreateInput) { in.Approvers = nil }, http.StatusBadRequest, "At least one approver should be provided"},
		{"bad username", func(_ *fixture, in *service.CreateInput) {
			in.Approvers = []service.ApproverInput{{Type: models.ApproverUser, Username: "ghost", Sequence: 1}}
		}, http.StatusBadRequest, "Invalid approver user: ghost"},
		{"non member", func(_ *fixture, in *service.CreateInput) { in.Approvers[0].ID = "stranger" }, http.StatusBadRequest,
			"Some users are not members of the project: stranger"},
		{"foreign bypasser group", func(_ *fixture, in *service.CreateInput) {
			in.Bypassers = []service.ApproverInput{{Type: models.ApproverGroup, ID: "g"}}
		}, http.StatusBadRequest, "One or more specified bypasser groups are not part of the organization or do not exist. Invalid or non-member group IDs: g"},
		{"too many approvals", func(_ *fixture, in *service.CreateInput) { in.Approvals = 2 }, http.StatusBadRequest, ""},
		{"delegated", func(_ *fixture, in *service.CreateInput) {
			in.DelegatedApproval = &models.DelegatedApproval{Type: "servicenow"}
		},
			http.StatusNotImplemented, ""},
		{"environment full", func(fx *fixture, _ *service.CreateInput) {
			fx.world.limit = ptr(1)
			fx.world.counts = map[uuid.UUID]int{fx.world.envs[0].ID: 1}
		}, http.StatusBadRequest, "Environment 'dev' already has the maximum of 1 approval policies. Delete policies you no longer use before creating another."},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fx := newFixture(t)
			in := fx.validCreate()
			tc.change(fx, in)
			_, err := fx.svc.Create(context.Background(), fx.actor, in)
			wantErr(t, err, tc.status, tc.msg)
			if len(fx.all(t)) != 0 {
				t.Fatal("a rejected create left a policy behind")
			}
		})
	}
}

func TestCreate_ConflictingPath(t *testing.T) {
	fx := newFixture(t)
	first := fx.create(t, fx.validCreate())
	_, err := fx.svc.Create(context.Background(), fx.actor, fx.validCreate())
	wantErr(t, err, http.StatusBadRequest, "A policy for secret path '/app' already exists in environment 'dev'")
	if all := fx.all(t); len(all) != 1 || all[0].ID() != first.ID() {
		t.Fatalf("state changed: %v", all)
	}
}

func TestUpdate(t *testing.T) {
	fx := newFixture(t)
	p := fx.create(t, fx.validCreate())
	in := &service.UpdateInput{Name: ptr("renamed"), SecretPath: "/other", Environments: []string{"staging"},
		Approvers:            []service.ApproverInput{{Type: models.ApproverUser, ID: fx.user, Sequence: 1}},
		RequestExpirationSet: true, RequestExpirationTime: ptr("2h"), RequireJustification: ptr(true)}
	got, err := fx.svc.Update(context.Background(), fx.actor, p.ID().String(), in)
	if err != nil {
		t.Fatal(err)
	}
	c := got.Constraints()
	if got.Name() != "renamed" || got.SecretPath() != "/other" || got.Environment().Slug != "staging" || *c.RequestExpirationTime != "2h" ||
		!c.RequireJustification || len(fx.world.resnapshot) != 1 {
		t.Fatalf("updated %+v %+v resnapshot %v", got.Record(), c, fx.world.resnapshot)
	}
}

func TestUpdate_Rejections(t *testing.T) {
	cases := []struct {
		name   string
		change func(fx *fixture, in *service.UpdateInput) string
		status int
		msg    string
	}{
		{"unknown policy", func(*fixture, *service.UpdateInput) string { return uuid.NewString() }, http.StatusNotFound, ""},
		{"no permission", func(fx *fixture, _ *service.UpdateInput) string {
			fx.world.allowed[service.ActionEdit] = false
			return ""
		}, http.StatusForbidden, ""},
		{"plan", func(fx *fixture, _ *service.UpdateInput) string { fx.world.planAllows = false; return "" }, http.StatusBadRequest,
			"Failed to update access approval policy due to plan restriction. Upgrade plan to update access approval policy."},
		{"missing env", func(_ *fixture, in *service.UpdateInput) string { in.Environments = []string{"prod"}; return "" }, http.StatusNotFound,
			"One or more environments not found: prod"},
		{"no approvers", func(_ *fixture, in *service.UpdateInput) string { in.Approvers = nil; return "" }, http.StatusBadRequest,
			"At least one approver should be provided"},
		{"delegated", func(_ *fixture, in *service.UpdateInput) string {
			in.DelegatedApprovalSet, in.DelegatedApproval = true, &models.DelegatedApproval{Type: "servicenow"}
			return ""
		}, http.StatusNotImplemented, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fx := newFixture(t)
			p := fx.create(t, fx.validCreate())
			in := &service.UpdateInput{Name: ptr("renamed"), Approvers: []service.ApproverInput{{Type: models.ApproverUser, ID: fx.user, Sequence: 1}}}
			id := tc.change(fx, in)
			if id == "" {
				id = p.ID().String()
			}
			_, err := fx.svc.Update(context.Background(), fx.actor, id, in)
			wantErr(t, err, tc.status, tc.msg)
			if all := fx.all(t); len(all) != 1 || all[0].Name() != "p" {
				t.Fatalf("state changed: %+v", all[0].Record())
			}
		})
	}
}

func TestDelete(t *testing.T) {
	fx := newFixture(t)
	p := fx.create(t, fx.validCreate())
	fx.world.grants = []string{"grant-1"}
	if _, err := fx.svc.Delete(context.Background(), fx.actor, p.ID().String()); err != nil {
		t.Fatal(err)
	}
	if len(fx.world.deleted) != 1 || fx.world.privileges[0] != "grant-1" || fx.world.alerts[0] != p.ID().String() {
		t.Fatalf("deleted %v privileges %v alerts %v", fx.world.deleted, fx.world.privileges, fx.world.alerts)
	}

	fx = newFixture(t)
	p = fx.create(t, fx.validCreate())
	fx.world.allowed[service.ActionDelete] = false
	_, err := fx.svc.Delete(context.Background(), fx.actor, p.ID().String())
	wantErr(t, err, http.StatusForbidden, "")
	if len(fx.world.deleted) != 0 {
		t.Fatal("a forbidden delete ran")
	}
	missing := uuid.NewString()
	_, err = fx.svc.Delete(context.Background(), fx.actor, missing)
	wantErr(t, err, http.StatusNotFound, "Secret approval policy with ID '"+missing+"' not found")
}

func TestReads(t *testing.T) {
	fx := newFixture(t)
	p := fx.create(t, fx.validCreate())
	list, err := fx.svc.List(context.Background(), fx.actor, "proj")
	if err != nil || len(list) != 1 {
		t.Fatalf("list %v %v", list, err)
	}
	if n, err := fx.svc.Count(context.Background(), fx.actor, "proj", "dev"); err != nil || n != 1 {
		t.Fatalf("count %d %v", n, err)
	}
	if n, err := fx.svc.Count(context.Background(), fx.actor, "proj", "staging"); err != nil || n != 0 {
		t.Fatalf("count staging %d %v", n, err)
	}
	_, err = fx.svc.Count(context.Background(), fx.actor, "proj", "prod")
	wantErr(t, err, http.StatusNotFound, "Environment with slug 'prod' not found")
	_, err = fx.svc.List(context.Background(), fx.actor, "nope")
	wantErr(t, err, http.StatusNotFound, "Project with slug 'nope' not found")
	if got, err := fx.svc.Get(context.Background(), fx.actor, p.ID().String()); err != nil || got.ID() != p.ID() {
		t.Fatalf("get %v %v", got, err)
	}
	missing := uuid.NewString()
	_, err = fx.svc.Get(context.Background(), fx.actor, missing)
	wantErr(t, err, http.StatusNotFound, "Cannot find access approval policy with ID "+missing)
	fx.world.allowed[service.ActionRead] = false
	_, err = fx.svc.Get(context.Background(), fx.actor, p.ID().String())
	wantErr(t, err, http.StatusForbidden, "")
	fx.world.member = false
	_, err = fx.svc.List(context.Background(), fx.actor, "proj")
	wantErr(t, err, http.StatusForbidden, "")
}
