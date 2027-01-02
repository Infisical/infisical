package service_test

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/service"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/store"
	secretchangepolicytest "github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type checker struct {
	canRead bool
	denied  service.Action
	hidden  map[string]bool
}

func (c checker) CanReadSecretImports(environment, secretPath string) bool {
	return !c.hidden[environment+":"+secretPath]
}

func (c checker) Assert(action service.Action) error {
	if (action == service.ActionRead && !c.canRead) || action == c.denied {
		return errutil.Forbidden("You are not allowed to %s on secret-approval", action).WithName("PermissionDenied")
	}
	return nil
}

type permissions struct {
	member, canRead bool
	denied          service.Action
	hiddenImports   map[string]bool
	calls           []string
}

func (p *permissions) Resolve(_ context.Context, _ *auth.Identity, projectID string) (service.Checker, error) {
	p.calls = append(p.calls, projectID)
	if !p.member {
		return nil, errutil.Forbidden("You are not a member of this project")
	}
	return checker{canRead: p.canRead, denied: p.denied, hidden: p.hiddenImports}, nil
}

type environments map[string]uuid.UUID

func (e environments) FindIDBySlug(_ context.Context, _ string, slug string) (*uuid.UUID, error) {
	if id, ok := e[slug]; ok {
		return &id, nil
	}
	return nil, nil
}

func (e environments) FindBySlugs(_ context.Context, _ string, slugs []string) ([]models.Environment, error) {
	var out []models.Environment
	for slug, id := range e {
		if slices.Contains(slugs, slug) {
			out = append(out, models.Environment{ID: id, Name: slug, Slug: slug})
		}
	}
	return out, nil
}

type autoApprovals map[string]*approvalmodels.AutoApprovalConfig

func (a autoApprovals) Validate(_ context.Context, _, _ string, c *approvalmodels.AutoApprovalConfig) (*approvalmodels.AutoApprovalConfig, error) {
	return c, nil
}

func (a autoApprovals) Replace(_ context.Context, id string, c *approvalmodels.AutoApprovalConfig) error {
	a[id] = c
	return nil
}

func (a autoApprovals) FindByPolicyIDs(_ context.Context, ids []string) (map[string]*approvalmodels.AutoApprovalConfig, error) {
	out := map[string]*approvalmodels.AutoApprovalConfig{}
	for _, id := range ids {
		if c, ok := a[id]; ok {
			out[id] = c
		}
	}
	return out, nil
}

type lifecycle struct {
	fake    *secretchangepolicytest.FakeStore
	revoked []*string
	fail    error
}

func (l *lifecycle) LockPolicy(ctx context.Context, _ *pgtx.Tx, id string) (bool, error) {
	got, _ := l.fake.Find(ctx, store.Filter{PolicyID: &id})
	return len(got) > 0, nil
}

func (l *lifecycle) DeletePolicy(_ context.Context, _ *pgtx.Tx, id string, revokedBy *string) error {
	l.fake.Remove(id)
	l.revoked = append(l.revoked, revokedBy)
	return nil
}

func (l *lifecycle) DeleteForPolicy(context.Context, *pgtx.Tx, string) error { return l.fail }

type fixture struct {
	fake       *secretchangepolicytest.FakeStore
	life       *lifecycle
	svc        *service.Service
	perms      *permissions
	actor      *auth.Identity
	projectID  string
	dev        uuid.UUID
	glob, root models.PolicyRecord
	approvals  *linkedApprovals
	autos      autoApprovals
	env        environments
	world      *world
	imports    *imports
}

func setup(t *testing.T) *fixture {
	fake := secretchangepolicytest.NewFakeStore()
	fx := &fixture{fake: fake, life: &lifecycle{fake: fake}, perms: &permissions{member: true, canRead: true}, actor: &auth.Identity{OrgID: uuid.New()},
		projectID: uuid.NewString(), dev: uuid.New()}
	env := models.Environment{ID: fx.dev, Name: "Development", Slug: "dev"}
	t0 := time.Unix(1700000000, 0)
	fx.glob = models.PolicyRecord{ID: uuid.New(), ProjectID: fx.projectID, OrganizationID: fx.actor.OrgID, CreatedAt: t0.Add(time.Hour),
		Environments: []models.GovernedEnvironment{{Environment: env, SecretPath: "/app/**"}}}
	fx.root = models.PolicyRecord{ID: uuid.New(), ProjectID: fx.projectID, OrganizationID: fx.actor.OrgID, CreatedAt: t0,
		Environments: []models.GovernedEnvironment{{Environment: env, SecretPath: "/"}}}
	_ = fake.Seed(t.Context(), fx.glob)
	_ = fake.Seed(t.Context(), fx.root)
	rules := &approvalmodels.AutoApprovalConfig{Rules: []approvalmodels.AutoApprovalRule{{ID: uuid.NewString(), Name: "r"}}}
	fx.autos = autoApprovals{fx.glob.ID.String(): rules}
	fx.approvals = newLinkedApprovals(fake)
	fx.env = environments{"dev": fx.dev, "staging": uuid.New()}
	for slug, id := range fx.env {
		fake.AddEnvironment(models.Environment{ID: id, Name: slug, Slug: slug})
	}
	fx.world = newWorld(fx.projectID)
	fx.imports = &imports{paths: map[string]string{}}
	stores := service.Stores{Policies: fake, Approvals: fx.approvals, AutoApprovals: fx.autos}
	fx.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{Policies: fake, Permissions: fx.perms,
		Tx: pgtx.NewInMemoryRunner(stores, func() func() {
			a, b := fake.Snapshot(), fx.approvals.snapshot()
			return func() { a(); b() }
		}), Lifecycle: fx.life, Alerts: fx.life,
		Environments: fx.env, AutoApprovals: fx.autos,
		Projects: fx.world, Plans: fx.world, Users: fx.world, Members: fx.world, Limits: fx.world, Imports: fx.imports})
	return fx
}

func TestList(t *testing.T) {
	fx := setup(t)
	got, err := fx.svc.List(t.Context(), fx.actor, fx.projectID)
	if err != nil || len(got) != 2 || got[0].Policy.ID() != fx.root.ID || got[0].AutoApproval != nil || !got[1].AutoApproval.HasRules() {
		t.Fatalf("list %+v %v", got, err)
	}
	fx.perms.canRead = false
	if _, err := fx.svc.List(t.Context(), fx.actor, fx.projectID); nameOf(err) != "PermissionDenied" {
		t.Fatalf("want forbidden, got %v", err)
	}
}

func TestGet(t *testing.T) {
	fx := setup(t)
	got, err := fx.svc.Get(t.Context(), fx.actor, fx.glob.ID.String())
	if err != nil || got.Policy.ID() != fx.glob.ID {
		t.Fatalf("get %v %v", got, err)
	}
	other := &auth.Identity{OrgID: uuid.New()}
	fx.perms.calls = nil
	_, err = fx.svc.Get(t.Context(), other, fx.glob.ID.String())
	if statusOf(err) != 404 || err.Error() != "Secret approval policy with ID '"+fx.glob.ID.String()+"' not found" {
		t.Fatalf("other org: %v", err)
	}
	if len(fx.perms.calls) != 0 {
		t.Fatal("the lookup fails before permission is resolved")
	}
	fx.perms.canRead = false
	if _, err := fx.svc.Get(t.Context(), fx.actor, fx.glob.ID.String()); nameOf(err) != "PermissionDenied" {
		t.Fatalf("want forbidden, got %v", err)
	}
}

func TestBoard(t *testing.T) {
	fx := setup(t)
	policy, hasRules, err := fx.svc.Board(t.Context(), fx.actor, fx.projectID, "dev", "/app/api/")
	if err != nil || policy.ID() != fx.glob.ID || !hasRules {
		t.Fatalf("board %v %v %v", policy, hasRules, err)
	}
	policy, hasRules, err = fx.svc.Board(t.Context(), fx.actor, fx.projectID, "dev", "/")
	if err != nil || policy.ID() != fx.root.ID || hasRules {
		t.Fatalf("root board %v %v %v", policy, hasRules, err)
	}
	if policy, _, err := fx.svc.Board(t.Context(), fx.actor, fx.projectID, "dev", "/other"); err != nil || policy != nil {
		t.Fatalf("a root policy governs only the root folder: %v %v", policy, err)
	}
	fx.perms.canRead = false
	if _, _, err := fx.svc.Board(t.Context(), fx.actor, fx.projectID, "dev", "/"); err != nil {
		t.Fatalf("board needs no read permission: %v", err)
	}
	_, _, err = fx.svc.Board(t.Context(), fx.actor, fx.projectID, "prod", "/")
	if statusOf(err) != 404 || err.Error() != "Environment with slug 'prod' not found in project with ID "+fx.projectID {
		t.Fatalf("missing env: %v", err)
	}
	fx.perms.member = false
	if _, _, err := fx.svc.Board(t.Context(), fx.actor, fx.projectID, "dev", "/"); statusOf(err) != 403 {
		t.Fatalf("non-member: %v", err)
	}
}

func asErr(err error) *errutil.Error {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e
	}
	return &errutil.Error{}
}

func nameOf(err error) string { return asErr(err).Name }
func statusOf(err error) int  { return asErr(err).Status }

func count(t *testing.T, fx *fixture) int {
	got, err := fx.fake.Find(t.Context(), store.Filter{ProjectID: &fx.projectID})
	if err != nil {
		t.Fatal(err)
	}
	return len(got)
}

func TestDelete(t *testing.T) {
	fx := setup(t)
	fx.perms.denied = service.ActionDelete
	if _, err := fx.svc.Delete(t.Context(), fx.actor, fx.glob.ID.String()); nameOf(err) != "PermissionDenied" || count(t, fx) != 2 {
		t.Fatalf("forbidden delete must leave the policy: %v", err)
	}
	fx.perms.denied = ""
	if _, err := fx.svc.Delete(t.Context(), &auth.Identity{OrgID: uuid.New()}, fx.glob.ID.String()); statusOf(err) != 404 || count(t, fx) != 2 {
		t.Fatalf("another org must read not found: %v", err)
	}
	fx.life.fail = errutil.DatabaseErr("boom")
	if _, err := fx.svc.Delete(t.Context(), fx.actor, fx.glob.ID.String()); err == nil || count(t, fx) != 2 {
		t.Fatalf("a failed alert cleanup rolls the delete back: %v", err)
	}
	fx.life.fail = nil
	fx.actor.Actor, fx.actor.ActorID = auth.ActorTypeUser, uuid.New()
	deleted, err := fx.svc.Delete(t.Context(), fx.actor, fx.glob.ID.String())
	if err != nil || deleted.ID() != fx.glob.ID || count(t, fx) != 1 {
		t.Fatalf("delete %v %v", deleted, err)
	}
	if last := fx.life.revoked[len(fx.life.revoked)-1]; last == nil || *last != fx.actor.ActorID.String() {
		t.Fatal("a user deleting the policy is recorded as revoking its grants")
	}
}
