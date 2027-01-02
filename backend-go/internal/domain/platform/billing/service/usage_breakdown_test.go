package service_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/infisical/api/internal/domain/platform/billing/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
)

func ptr[T any](value T) *T { return &value }

func TestUsageBreakdown_SplitsByOrgAndProject(t *testing.T) {
	h := newHarness(t)
	h.usage.Breakdowns["identities"] = licensemodels.UsageBreakdown{Total: 12, Users: 2, Rows: []licensemodels.UsageAttribution{
		{OrgID: h.orgID, Count: 3},
		{OrgID: h.orgID, ProjectID: ptr("p1"), Count: 4},
		{OrgID: h.orgID, ProjectID: ptr("gone"), Count: 1},
		{OrgID: "deleted-org", Count: 2},
	}}

	breakdown, err := h.svc.UsageBreakdown(context.Background(), h.actor, h.orgID, "identities", false)
	if err != nil {
		t.Fatal(err)
	}
	if orgID, ok := h.usage.LastScope.OrgID(); !ok || orgID != h.orgID {
		t.Fatalf("counted scope = %q, want the root org", orgID)
	}
	encoded, _ := json.Marshal(breakdown)
	want := `{"dimensionKey":"identities","total":12,"userCount":2,"scopedCount":10,"hasProjectDetail":true,"unit":"machine identity","scopes":[` +
		`{"orgId":"` + h.orgID + `","name":"Acme","isRoot":true,"parentOrgName":null,"count":8,"orgLevelCount":3,"projects":[{"id":"p1","name":"Payments","count":4},{"id":"gone","name":"Deleted project","count":1}]},` +
		`{"orgId":"deleted-org","name":"Deleted organization","isRoot":false,"parentOrgName":null,"count":2,"orgLevelCount":2,"projects":[]}]}`
	if string(encoded) != want {
		t.Fatalf("breakdown =\n%s\nwant\n%s", encoded, want)
	}
}

func TestUsageBreakdown_OrgWideAndOrgOnlyDimensions(t *testing.T) {
	h := newHarness(t)
	h.usage.Breakdowns["user_identities"] = licensemodels.UsageBreakdown{Total: 5, Users: 5}
	h.usage.Breakdowns["pam_identities"] = licensemodels.UsageBreakdown{Total: 0}

	users, err := h.svc.UsageBreakdown(context.Background(), h.actor, h.orgID, "user_identities", false)
	if err != nil || len(users.Scopes) != 0 || users.ScopedCount != 0 || users.HasProjectDetail {
		t.Fatalf("user identities are one org-wide figure: %+v, %v", users, err)
	}
	// The tree's root is listed even when it holds nothing.
	pam, err := h.svc.UsageBreakdown(context.Background(), h.actor, h.orgID, "pam_identities", false)
	if err != nil || len(pam.Scopes) != 1 || pam.Scopes[0].OrgID != h.orgID || pam.Scopes[0].Count != 0 {
		t.Fatalf("pam = %+v, %v", pam, err)
	}
}

func TestUsageBreakdown_Rejections(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()

	_, err := h.svc.UsageBreakdown(ctx, h.actor, h.orgID, "agent_vault_brokered_requests", false)
	wantAPIError(t, err, http.StatusBadRequest, "'agent_vault_brokered_requests' is not a usage dimension that can be broken down by scope.")
	_, err = h.svc.UsageBreakdown(ctx, h.actor, h.orgID, "internal_cas", false)
	wantAPIError(t, err, http.StatusBadRequest, "'internal_cas' is not a usage dimension that can be broken down by scope.")

	// Cloud never reads across orgs, super admin or not.
	h.actor.IsSuperAdmin = true
	_, err = h.svc.UsageBreakdown(ctx, h.actor, h.orgID, "identities", true)
	wantAPIError(t, err, http.StatusForbidden, "Instance-wide usage can only be read by an instance admin on a self-hosted instance.")

	h.perms.Actions[h.orgID] = nil
	_, err = h.svc.UsageBreakdown(ctx, h.actor, h.orgID, "identities", false)
	wantAPIError(t, err, http.StatusForbidden, "")
}

func TestUsageBreakdown_InstanceWideForSelfHostedAdmin(t *testing.T) {
	h := newHarness(t, func(deps *service.Deps) { deps.Config.IsCloud = false })
	h.actor.IsSuperAdmin = true
	h.usage.Breakdowns["identities"] = licensemodels.UsageBreakdown{Total: 1, Rows: []licensemodels.UsageAttribution{{OrgID: h.otherOrg, Count: 1}}}

	breakdown, err := h.svc.UsageBreakdown(context.Background(), h.actor, h.orgID, "identities", true)
	if err != nil {
		t.Fatal(err)
	}
	if _, scoped := h.usage.LastScope.OrgID(); scoped {
		t.Fatal("instance-wide must count the whole instance")
	}
	// Instance-wide, no org is kept at zero.
	if len(breakdown.Scopes) != 1 || breakdown.Scopes[0].Name != "Zenith" {
		t.Fatalf("scopes = %+v", breakdown.Scopes)
	}
}

func TestBillableOrganizations(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()

	orgs, total, err := h.svc.BillableOrganizations(ctx, h.actor, h.orgID, "ACM", 100, 0)
	if err != nil || total != 1 || len(orgs) != 1 || orgs[0].ID != h.orgID {
		t.Fatalf("own org: %v %d %v", orgs, total, err)
	}
	if orgs, total, _ = h.svc.BillableOrganizations(ctx, h.actor, h.orgID, "zen", 100, 0); total != 0 || len(orgs) != 0 {
		t.Fatalf("a member never sees another org: %v", orgs)
	}
	if orgs, total, _ = h.svc.BillableOrganizations(ctx, h.actor, h.orgID, "", 100, 1); total != 1 || len(orgs) != 0 {
		t.Fatalf("past the only page: %v %d", orgs, total)
	}
	_, _, err = h.svc.BillableOrganizations(ctx, h.actor, h.subOrg, "", 100, 0)
	wantAPIError(t, err, http.StatusForbidden, "Child organization cannot do this operation")

	selfHosted := newHarness(t, func(deps *service.Deps) { deps.Config.IsCloud = false })
	selfHosted.actor.IsSuperAdmin = true
	if orgs, total, err = selfHosted.svc.BillableOrganizations(ctx, selfHosted.actor, selfHosted.orgID, "", 1, 1); err != nil || total != 2 || len(orgs) != 1 || orgs[0].Name != "Zenith" {
		t.Fatalf("instance admin pages every root org: %v %d %v", orgs, total, err)
	}
}
