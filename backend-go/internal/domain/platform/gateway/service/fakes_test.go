package service

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

func testLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func actorIn(orgID string) *auth.Identity {
	return &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.MustParse(orgID)}
}

// fakePermission allows everything except the denied actions and records the calls, so a test
// can assert the order of checks.
type fakePermission struct {
	denied map[Action]bool
	calls  *[]string
}

func (p fakePermission) Assert(_ context.Context, _ *auth.Identity, action Action, subject Subject) error {
	if p.calls != nil {
		*p.calls = append(*p.calls, "permission:"+string(action))
	}
	if p.denied[action] {
		return errutil.Forbidden("You are not allowed to %s on %s", action, subject).WithName("PermissionDenied")
	}
	return nil
}

type fakeLicense struct {
	features map[licensemodels.PlanFeature]bool
	limits   map[string]any
	calls    *[]string
}

func (l fakeLicense) HasFeature(_ context.Context, _ string, feature licensemodels.PlanFeature) bool {
	if l.calls != nil {
		*l.calls = append(*l.calls, "plan:"+string(feature))
	}
	return l.features[feature]
}

func (l fakeLicense) ResourceLimits(context.Context, string) licensemodels.ResourceLimits {
	if l.limits == nil {
		return licensemodels.NoResourceLimits()
	}
	plan, err := licensemodels.RestorePlan(l.limits)
	if err != nil {
		panic(err)
	}
	return licensemodels.ResourceLimitsFromPlan(plan)
}

type fakePoolUsage struct {
	counts      map[string]int
	resources   *models.PoolConnectedResources
	iacProjects []models.ConnectedIacProject
	countCalls  [][]string
}

func (u *fakePoolUsage) ListForPool(context.Context, string) (*models.PoolConnectedResources, error) {
	if u.resources == nil {
		return &models.PoolConnectedResources{}, nil
	}
	return u.resources, nil
}

func (u *fakePoolUsage) ListIacProjectsForPool(context.Context, string) ([]models.ConnectedIacProject, error) {
	return u.iacProjects, nil
}

func (u *fakePoolUsage) CountForPools(_ context.Context, poolIDs []string) (map[string]int, error) {
	u.countCalls = append(u.countCalls, poolIDs)
	return u.counts, nil
}

type fakeReviewers struct {
	throughPool    []KubernetesReviewer
	throughGateway []KubernetesReviewer
}

func (r fakeReviewers) ListThroughPool(context.Context, string) ([]KubernetesReviewer, error) {
	return r.throughPool, nil
}

func (r fakeReviewers) ListThroughGateway(context.Context, string) ([]KubernetesReviewer, error) {
	return r.throughGateway, nil
}

func assertRefused(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var refusal *errutil.Error
	if !errors.As(err, &refusal) {
		t.Fatalf("got %v, want an errutil.Error", err)
	}
	if refusal.Status != status || refusal.Name != name || refusal.Message != message {
		t.Fatalf("got %d %s %q, want %d %s %q", refusal.Status, refusal.Name, refusal.Message, status, name, message)
	}
}
