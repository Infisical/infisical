package service_test

import (
	"context"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	approvalmodels "github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/service"
	secretchangepolicytest "github.com/infisical/api/internal/domain/secretsmanager/secretchangepolicy/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type checker struct{ canRead bool }

func (c checker) Assert(service.Action) error {
	if !c.canRead {
		return errutil.Forbidden("You are not allowed to read on secret-approval").WithName("PermissionDenied")
	}
	return nil
}

type permissions struct {
	member, canRead bool
	calls           []string
}

func (p *permissions) Resolve(_ context.Context, _ *auth.Identity, projectID string) (service.Checker, error) {
	p.calls = append(p.calls, projectID)
	if !p.member {
		return nil, errutil.Forbidden("You are not a member of this project")
	}
	return checker{p.canRead}, nil
}

type environments map[string]uuid.UUID

func (e environments) FindIDBySlug(_ context.Context, _ string, slug string) (*uuid.UUID, error) {
	if id, ok := e[slug]; ok {
		return &id, nil
	}
	return nil, nil
}

type autoApprovals map[string]*approvalmodels.AutoApprovalConfig

func (a autoApprovals) FindByPolicyIDs(_ context.Context, ids []string) (map[string]*approvalmodels.AutoApprovalConfig, error) {
	out := map[string]*approvalmodels.AutoApprovalConfig{}
	for _, id := range ids {
		if c, ok := a[id]; ok {
			out[id] = c
		}
	}
	return out, nil
}

type fixture struct {
	svc        *service.Service
	perms      *permissions
	actor      *auth.Identity
	projectID  string
	dev        uuid.UUID
	glob, root models.PolicyRecord
}

func setup(t *testing.T) *fixture {
	fake := secretchangepolicytest.NewFakeStore()
	fx := &fixture{perms: &permissions{member: true, canRead: true}, actor: &auth.Identity{OrgID: uuid.New()},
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
	fx.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{Policies: fake, Permissions: fx.perms,
		Environments: environments{"dev": fx.dev}, AutoApprovals: autoApprovals{fx.glob.ID.String(): rules}})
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
