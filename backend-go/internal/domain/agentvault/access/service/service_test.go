package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/agentvault/access/models"
	"github.com/infisical/api/internal/domain/agentvault/access/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
)

type license struct {
	cloud bool
	plan  *licensemodels.Plan
}

func (l license) IsCloud() bool                                       { return l.cloud }
func (l license) GetPlan(context.Context, string) *licensemodels.Plan { return l.plan }

type orgs struct{}

func (orgs) RootOrgID(_ context.Context, orgID string) (string, error) {
	return "root-of-" + orgID, nil
}

type cache struct {
	used  int
	err   error
	reads []string
}

func (c *cache) Read(_ context.Context, rootOrgID string, _ time.Time) (int, error) {
	c.reads = append(c.reads, rootOrgID)
	return c.used, c.err
}

func newService(t *testing.T, cloud bool, agentVault any, c *cache) *service.Service {
	plan, err := licensemodels.RestorePlan(map[string]any{"agentVault": agentVault})
	if err != nil {
		t.Fatal(err)
	}
	return service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		License: license{cloud: cloud, plan: plan}, Orgs: orgs{}, FreeUsage: c,
	})
}

func TestGetAccess(t *testing.T) {
	ctx := context.Background()
	onPlan := &cache{}
	if a := newService(t, true, true, onPlan).GetAccess(ctx, "org"); a.State() != models.StatePlan || len(onPlan.reads) != 0 {
		t.Fatal("a plan that includes Agent Vault must not read the count")
	}
	free := &cache{used: 5000}
	svc := newService(t, true, false, free)
	if a := svc.GetAccess(ctx, "sub"); a.State() != models.StateLimitReached || free.reads[0] != "root-of-sub" {
		t.Fatalf("state = %s reads = %v", a.State(), free.reads)
	}
	if err := svc.AssertCanBroker(ctx, "sub"); err == nil {
		t.Fatal("past the limit must refuse")
	}
	outage := newService(t, true, false, &cache{err: errors.New("redis down")})
	if err := outage.AssertCanBroker(ctx, "org"); err != nil {
		t.Fatalf("an outage blocked brokering: %v", err)
	}
	if a := newService(t, false, false, &cache{used: 9000}).GetAccess(ctx, "org"); a.State() != models.StateSelfHosted {
		t.Fatal("self-hosted is never limited")
	}
}
