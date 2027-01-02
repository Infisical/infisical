package service_test

import (
	"context"
	"errors"
	"log/slog"
	"reflect"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/models"
	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/service"
	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/store"
	auditreporttest "github.com/infisical/api/internal/domain/secretsmanager/auditreport/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var errDenied = errutil.Forbidden("denied")

type checker map[string]bool

func (c checker) Can(action string) bool { return c[action] }
func (c checker) Assert(action string) error {
	if c[action] {
		return nil
	}
	return errDenied
}

// permissions grants actions per user, in every project and the org.
type permissions map[uuid.UUID]checker

func (p permissions) Project(_ context.Context, actor *auth.Identity, _ string) (service.Checker, error) {
	c, ok := p[actor.ActorID]
	if !ok {
		return nil, errutil.Forbidden("You are not a member of this project")
	}
	return c, nil
}

func (p permissions) Org(ctx context.Context, actor *auth.Identity) (service.Checker, error) {
	return p.Project(ctx, actor, "")
}

type plans bool

func (p plans) HasInsights(context.Context, uuid.UUID) bool { return bool(p) }

type projects map[string]bool

func (p projects) UsesSecretV2Bridge(_ context.Context, id string) (bool, bool, error) {
	bridged, ok := p[id]
	return ok, bridged, nil
}

type users struct {
	emails  map[uuid.UUID]string
	members map[string]uuid.UUID
}

func (u users) Email(_ context.Context, id uuid.UUID) (*string, error) {
	if e, ok := u.emails[id]; ok {
		return &e, nil
	}
	return nil, nil
}

func (u users) OrgMemberIDsByUsername(context.Context, uuid.UUID, []string) (map[string]uuid.UUID, error) {
	return u.members, nil
}

type queue struct{ ids []string }

func (q *queue) EnqueueGeneration(_ context.Context, id string) error {
	q.ids = append(q.ids, id)
	return nil
}

var (
	requester = uuid.New()
	viewer    = uuid.New()
	outsider  = uuid.New()
	all       = checker{service.ActionRead: true, service.ActionGenerateReport: true, service.ActionDeleteReport: true}
	stale     = []models.Config{{Type: models.TypeStaleSecrets, Inputs: map[string]any{"staleDays": 90}}}
)

const projectID, legacyProjectID = "project-v3", "project-v1"

type env struct {
	svc   *service.Service
	deps  *service.Deps
	store *auditreporttest.FakeStore
	queue *queue
	actor *auth.Identity
}

func setup(t *testing.T) env {
	t.Helper()
	st := auditreporttest.NewFakeStore()
	q := &queue{}
	deps := &service.Deps{
		Store: st, Tx: pgtx.NewInMemoryRunner(service.Stores{Reports: st}, st.Snapshot),
		Permissions: permissions{requester: all, viewer: checker{service.ActionRead: true}, outsider: checker{}},
		Plans:       plans(true), Projects: projects{projectID: true, legacyProjectID: false},
		Users: users{emails: map[uuid.UUID]string{requester: "requester@example.com"},
			members: map[string]uuid.UUID{"viewer@example.com": viewer, "outsider@example.com": outsider}},
		Queue: q,
	}
	return env{svc: service.New(context.Background(), slog.New(slog.DiscardHandler), deps), deps: deps, store: st, queue: q,
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: requester, OrgID: uuid.New()}}
}

func message(err error) string {
	var apiErr *errutil.Error
	if errors.As(err, &apiErr) {
		return apiErr.Message
	}
	return ""
}

func TestRequestProjectReport_QueuesGeneration(t *testing.T) {
	e := setup(t)
	r, err := e.svc.RequestProjectReport(context.Background(), e.actor, projectID, stale, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !r.InProject(projectID) || r.Status != models.StatusPending || !reflect.DeepEqual(r.EmailRecipients, []string{"requester@example.com"}) ||
		*r.RequestedByUserID != requester.String() || !reflect.DeepEqual(e.queue.ids, []string{r.ID}) {
		t.Fatalf("report = %+v, queued %v", r, e.queue.ids)
	}
	r2, err := e.svc.RequestProjectReport(context.Background(), e.actor, "other-project", stale, []string{" Viewer@Example.com"})
	if err == nil || message(err) != "Project with ID 'other-project' not found" || r2 != nil {
		t.Fatalf("other project: %v", err)
	}
}

func TestRequestProjectReport_Rejections(t *testing.T) {
	twice := append(append([]models.Config{}, stale...), stale...)
	cases := []struct {
		name       string
		project    string
		configs    []models.Config
		recipients []string
		prepare    func(env)
		want       string
	}{
		{"plan", projectID, stale, nil, func(e env) { e.deps.Plans = plans(false) }, "Audit reports are not available on your plan. Please upgrade to access audit reports."},
		{"permission", projectID, stale, nil, func(e env) { e.actor.ActorID = viewer }, "denied"},
		{"legacy project", legacyProjectID, stale, nil, nil, "Audit reports are not supported for this project version"},
		{"repeated type", projectID, twice, nil, nil, "Each report type can only be requested once per batch: STALE_SECRETS"},
		{"recipient without access", projectID, stale, []string{"viewer@example.com", "outsider@example.com", "nobody@example.com"}, nil,
			"The following recipients cannot receive this report because they are not members of your organization with access to insights: 'outsider@example.com', 'nobody@example.com'. Remove them from the recipient list, or grant them insights access, and try again."},
		{"too many recipients", projectID, stale, make([]string, 21), nil, "A maximum of 20 recipients is allowed"},
		{"requester without email", projectID, stale, nil, func(e env) { e.deps.Users = users{} }, "At least one email recipient is required"},
		{"report in flight", projectID, stale, nil, func(e env) {
			e.store.Seed(models.NewProjectReport(projectID, requester.String(), stale, []string{}))
		}, "This project already has 1 reports in progress. Please wait for them to finish."},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := setup(t)
			if tc.prepare != nil {
				tc.prepare(e)
			}
			before := e.store.All()
			if _, err := e.svc.RequestProjectReport(context.Background(), e.actor, tc.project, tc.configs, tc.recipients); message(err) != tc.want {
				t.Fatalf("err = %v, want %q", err, tc.want)
			}
			if !reflect.DeepEqual(before, e.store.All()) || len(e.queue.ids) != 0 {
				t.Fatal("state changed on rejection")
			}
		})
	}
}

func TestRequestProjectReport_RequesterWithoutReadIsForbidden(t *testing.T) {
	e := setup(t)
	e.deps.Permissions = permissions{requester: checker{service.ActionGenerateReport: true}}
	_, err := e.svc.RequestProjectReport(context.Background(), e.actor, projectID, stale, nil)
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Status != 403 {
		t.Fatalf("err = %v", err)
	}
}

func TestRequestOrgReport_ClickHouseTypes(t *testing.T) {
	e := setup(t)
	configs := []models.Config{{Type: models.TypeOrgAuthMethods, Inputs: map[string]any{}}}
	_, err := e.svc.RequestOrgReport(context.Background(), e.actor, configs, nil)
	if message(err) != "The following reports require audit logs to be stored in ClickHouse, which is not enabled on this instance: 'Auth Methods (Past 7 Days)'" {
		t.Fatalf("err = %v", err)
	}
	e.deps.ClickHouseAuditLogs = true
	r, err := e.svc.RequestOrgReport(context.Background(), e.actor, configs, []string{"viewer@example.com"})
	if err != nil || !r.InOrg(e.actor.OrgID.String()) || len(e.queue.ids) != 1 {
		t.Fatalf("report = %+v, %v", r, err)
	}
	if _, err := e.svc.RequestOrgReport(context.Background(), e.actor, configs, nil); message(err) !=
		"This organization already has 1 reports in progress. Please wait for them to finish." {
		t.Fatalf("second request: %v", err)
	}
}

func TestReadsAndDeletes_HideOtherScopes(t *testing.T) {
	e := setup(t)
	project := e.store.Seed(models.NewProjectReport(projectID, requester.String(), stale, []string{}))
	org := e.store.Seed(models.NewOrgReport(e.actor.OrgID.String(), requester.String(), nil, []string{}))
	ctx := context.Background()

	if _, err := e.svc.GetProjectReport(ctx, e.actor, projectID, org.ID); message(err) != "Audit report with ID '"+org.ID+"' not found" {
		t.Fatalf("org report on project route: %v", err)
	}
	if _, err := e.svc.GetProjectReport(ctx, e.actor, legacyProjectID, project.ID); err == nil {
		t.Fatal("report read through another project")
	}
	if _, err := e.svc.DeleteOrgReport(ctx, e.actor, project.ID); err == nil {
		t.Fatal("project report deleted on org route")
	}
	viewerActor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: viewer, OrgID: e.actor.OrgID}
	if _, err := e.svc.DeleteProjectReport(ctx, viewerActor, projectID, project.ID); message(err) != "Audit report with ID '"+project.ID+"' not found" {
		t.Fatalf("viewer delete: %v", err)
	}
	if len(e.store.All()) != 2 {
		t.Fatal("rejected delete removed a report")
	}

	list, err := e.svc.ListProjectReports(ctx, viewerActor, projectID, store.Page{Offset: 0, Limit: 10})
	if err != nil || list.TotalCount != 1 || list.Reports[0].ID != project.ID {
		t.Fatalf("ListProjectReports = %+v, %v", list, err)
	}
	orgList, err := e.svc.ListOrgReports(ctx, e.actor, store.Page{Offset: 0, Limit: 10})
	if err != nil || orgList.TotalCount != 1 || orgList.Reports[0].ID != org.ID {
		t.Fatalf("ListOrgReports = %+v, %v", orgList, err)
	}
	if _, err := e.svc.DeleteProjectReport(ctx, e.actor, projectID, project.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.DeleteOrgReport(ctx, e.actor, org.ID); err != nil {
		t.Fatal(err)
	}
	if len(e.store.All()) != 0 {
		t.Fatal("reports left after delete")
	}
}
