package service_test

import (
	"context"
	"encoding/json"
	"errors"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"log/slog"
	"net/http"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/billing/models"
	"github.com/infisical/api/internal/domain/platform/billing/service"
	billingtest "github.com/infisical/api/internal/domain/platform/billing/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const catalogJSON = `{"products":[{"id":"secrets-manager","name":"Secrets Manager","addon":false,
  "dimensions":[{"key":"identities","label":"Identities","noun":"identity"},{"key":"unmetered_things","label":"Things","noun":"thing"}],
  "plans":[{"tier":"pro","name":"Pro","selfServe":true,"salesLed":false,"prices":[
    {"dimensionKey":"identities","cadence":"monthly","unitAmountCents":1800},
    {"dimensionKey":"identities","cadence":"annual","unitAmountCents":1500,"includedQuantity":2},
    {"dimensionKey":"unmetered_things","cadence":"annual","unitAmountCents":100,"includedQuantity":3}]},
   {"tier":"enterprise","name":"Enterprise","selfServe":false,"salesLed":true,"prices":[]}],
  "comparison":[],"includes":[]}]}`

type harness struct {
	svc      *service.Service
	server   *billingtest.FakeLicenseServer
	plans    *billingtest.FakePlans
	actor    *auth.Identity
	orgID    string
	subOrg   string
	now      time.Time
	perms    *billingtest.FakePermissions
	siteURL  string
	usage    *billingtest.FakeMetering
	otherOrg string
}

func newHarness(t *testing.T, configure ...func(*service.Deps)) *harness {
	t.Helper()
	org := uuid.New()
	h := &harness{
		server: billingtest.NewFakeLicenseServer(), plans: &billingtest.FakePlans{},
		orgID: org.String(), subOrg: uuid.NewString(), now: time.Unix(1_800_000_000, 0),
		actor: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: org, RootOrgID: org},
	}
	h.usage = &billingtest.FakeMetering{FakeUsage: billingtest.FakeUsage{"identities": 7}, Breakdowns: map[string]licensemodels.UsageBreakdown{}}
	h.otherOrg = uuid.NewString()
	h.server.SetCatalog(catalogJSON)
	h.server.RegionTag = "us"
	h.perms = &billingtest.FakePermissions{
		Actions: map[string][]service.BillingAction{
			h.orgID:  {service.BillingRead, service.BillingManage},
			h.subOrg: {service.BillingRead, service.BillingManage},
		},
		SubOrgs: map[string]bool{h.subOrg: true},
	}
	deps := &service.Deps{
		Permissions: h.perms, LicenseServer: h.server, Plans: h.plans,
		Usage: h.usage,
		Orgs:  billingtest.FakeOrgs{h.orgID: "Acme", h.otherOrg: "Zenith"}, Projects: billingtest.FakeProjects{"p1": "Payments"},
		Config: service.Config{IsCloud: true, SiteURL: "https://app.infisical.com"},
		Now:    func() time.Time { return h.now },
	}
	for _, apply := range configure {
		apply(deps)
	}
	h.svc = service.New(context.Background(), slog.New(slog.DiscardHandler), deps)
	return h
}

func (h *harness) readOnly() { h.perms.Actions[h.orgID] = []service.BillingAction{service.BillingRead} }

func wantAPIError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Status != status || (message != "" && apiErr.Message != message) {
		t.Fatalf("want %d %q, got %v", status, message, err)
	}
}

func lastBody(t *testing.T, server *billingtest.FakeLicenseServer) map[string]any {
	t.Helper()
	calls := server.Calls()
	if len(calls) == 0 {
		t.Fatal("the License Server was not called")
	}
	var body map[string]any
	if err := json.Unmarshal(calls[len(calls)-1].Body, &body); err != nil {
		t.Fatal(err)
	}
	return body
}

// Every change is refused before the License Server is called or the plan is touched.
func TestChanges_RefusedWithoutManageBilling(t *testing.T) {
	ctx := context.Background()
	changes := map[string]func(h *harness, orgID string) error{
		"OpenPortal": func(h *harness, orgID string) error { _, err := h.svc.OpenPortal(ctx, h.actor, orgID, ""); return err },
		"BuyProduct": func(h *harness, orgID string) error {
			_, err := h.svc.BuyProduct(ctx, h.actor, orgID, service.Purchase{ProductID: "secrets-manager"})
			return err
		},
		"PreviewChange": func(h *harness, orgID string) error {
			_, err := h.svc.PreviewChange(ctx, h.actor, orgID, service.ChangeToPreview{})
			return err
		},
		"UpgradeProduct": func(h *harness, orgID string) error {
			_, err := h.svc.UpgradeProduct(ctx, h.actor, orgID, service.Upgrade{})
			return err
		},
		"ChangeCommitments": func(h *harness, orgID string) error {
			_, err := h.svc.ChangeCommitments(ctx, h.actor, orgID, "secrets-manager", nil)
			return err
		},
		"RemoveProduct": func(h *harness, orgID string) error {
			_, err := h.svc.RemoveProduct(ctx, h.actor, orgID, "x")
			return err
		},
		"StartTrial": func(h *harness, orgID string) error {
			_, _, err := h.svc.StartTrial(ctx, h.actor, orgID, service.TrialStart{})
			return err
		},
		"CancelTrial": func(h *harness, orgID string) error {
			_, err := h.svc.CancelTrial(ctx, h.actor, orgID, "x")
			return err
		},
		"ConfirmTrialPayment": func(h *harness, orgID string) error {
			_, _, err := h.svc.ConfirmTrialPayment(ctx, h.actor, orgID, "")
			return err
		},
	}
	for name, change := range changes {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			h.readOnly()
			wantAPIError(t, change(h, h.orgID), http.StatusForbidden, "")
			wantAPIError(t, change(h, h.subOrg), http.StatusForbidden, "Child organization cannot do this operation")
			wantAPIError(t, change(h, uuid.NewString()), http.StatusForbidden, "")
			if len(h.server.Calls()) != 0 || len(h.plans.Refreshes()) != 0 {
				t.Fatalf("nothing may change: calls=%v refreshes=%v", h.server.Calls(), h.plans.Refreshes())
			}
		})
	}
}

func TestBuyProduct_AnnualSeedsLiveUsage(t *testing.T) {
	h := newHarness(t)
	h.server.Answer(http.MethodPost, "/subscription/products", 200, `{"outcome":"checkout_created","checkoutUrl":"https://checkout.stripe.com/c/1"}`)
	got, err := h.svc.BuyProduct(context.Background(), h.actor, h.orgID, service.Purchase{
		ProductID: "secrets-manager", Cadence: "annual", Email: "a@acme.com", ReturnPath: "/organizations/x/billing?tab=plans",
	})
	if err != nil {
		t.Fatal(err)
	}
	if got.Outcome != "checkout_created" || got.CheckoutURL != "https://checkout.stripe.com/c/1" || got.Plan != "pro" || got.Cadence != models.CadenceAnnual {
		t.Fatalf("got %+v", got)
	}
	want := map[string]any{
		"productId": "secrets-manager", "plan": "pro", "cadence": "annual", "email": "a@acme.com", "region": "us",
		"quantities":    map[string]any{"identities": 7.0, "unmetered_things": 3.0},
		"declaredUsage": map[string]any{"identities": 7.0},
		"returnUrl":     "https://app.infisical.com/organizations/x/billing?tab=plans",
	}
	if body := lastBody(t, h.server); !reflect.DeepEqual(body, want) {
		t.Fatalf("got %v", body)
	}
	if !reflect.DeepEqual(h.plans.Refreshes(), []billingtest.Refresh{{OrgID: h.orgID, AfterBillingChange: true, Checkout: true}}) {
		t.Fatalf("a checkout revalidates over the checkout window: %v", h.plans.Refreshes())
	}
}

func TestBuyProduct_Outcomes(t *testing.T) {
	ctx := context.Background()
	buy := func(h *harness) (*service.PurchaseOutcome, error) {
		return h.svc.BuyProduct(ctx, h.actor, h.orgID, service.Purchase{ProductID: "secrets-manager"})
	}
	t.Run("updated in place", func(t *testing.T) {
		h := newHarness(t)
		h.server.Answer(http.MethodPost, "/subscription/products", 200, `{"outcome":"subscription_updated","subscriptionId":"sub_1"}`)
		got, err := buy(h)
		if err != nil || got.Outcome != "subscription_updated" || got.SubscriptionID != "sub_1" || got.Cadence != models.CadenceMonthly {
			t.Fatalf("got %+v, %v", got, err)
		}
		if _, sent := lastBody(t, h.server)["quantities"]; sent {
			t.Fatal("a monthly line sends no commitment")
		}
		if !reflect.DeepEqual(h.plans.Refreshes(), []billingtest.Refresh{{OrgID: h.orgID, AfterBillingChange: true}}) {
			t.Fatalf("got %v", h.plans.Refreshes())
		}
	})
	t.Run("payment approval", func(t *testing.T) {
		h := newHarness(t)
		h.server.Answer(http.MethodPost, "/subscription/products", 200, `{"outcome":"payment_action_required","paymentUrl":"https://invoice.stripe.com/i/1"}`)
		got, err := buy(h)
		if err != nil || got.Outcome != "payment_action_required" || got.PaymentURL != "https://invoice.stripe.com/i/1" {
			t.Fatalf("got %+v, %v", got, err)
		}
		if !h.plans.Refreshes()[0].Checkout {
			t.Fatal("a payment approval revalidates over the checkout window")
		}
	})
	t.Run("payment approval without an https link", func(t *testing.T) {
		h := newHarness(t)
		h.server.Answer(http.MethodPost, "/subscription/products", 200, `{"outcome":"payment_action_required","paymentUrl":"http://invoice.stripe.com/i/1"}`)
		_, err := buy(h)
		wantAPIError(t, err, 400, "Your bank needs you to approve this payment, but we couldn't get the approval link. Open the billing portal to complete it.")
		var apiErr *errutil.Error
		errors.As(err, &apiErr)
		if !reflect.DeepEqual(apiErr.Details, map[string]string{"code": "payment_action_required"}) || len(h.plans.Refreshes()) != 0 {
			t.Fatalf("details=%v refreshes=%v", apiErr.Details, h.plans.Refreshes())
		}
	})
	t.Run("checkout without a URL", func(t *testing.T) {
		h := newHarness(t)
		h.server.Answer(http.MethodPost, "/subscription/products", 200, `{"outcome":"checkout_created"}`)
		_, err := buy(h)
		wantAPIError(t, err, 500, "Checkout session did not return a URL")
		if len(h.plans.Refreshes()) != 0 {
			t.Fatal("the plan is not revalidated")
		}
	})
	t.Run("unknown product", func(t *testing.T) {
		h := newHarness(t)
		_, err := h.svc.BuyProduct(ctx, h.actor, h.orgID, service.Purchase{ProductID: "pki"})
		wantAPIError(t, err, 404, "Product with ID 'pki' not found")
	})
	t.Run("sales-led plan", func(t *testing.T) {
		h := newHarness(t)
		_, err := h.svc.BuyProduct(ctx, h.actor, h.orgID, service.Purchase{ProductID: "secrets-manager", Plan: "enterprise"})
		wantAPIError(t, err, 400, "This product is not available for self-serve checkout")
		if len(h.server.Calls()) != 0 {
			t.Fatal("nothing is bought")
		}
	})
	t.Run("no site URL", func(t *testing.T) {
		h := newHarness(t, func(deps *service.Deps) { deps.Config.SiteURL = "" })
		_, err := buy(h)
		wantAPIError(t, err, 500, "Failed to build a billing return URL")
	})
}

func TestPreviewChange(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.server.Answer(http.MethodPost, "/subscription/preview", 200, `{"currency":"usd","prorationAmount":1250,"additionalCharges":250,
	  "nextInvoiceTotal":9000,"nextRecurringTotal":9000,"prorationDate":1800000000,
	  "lines":[{"description":"Pro","amount":1250,"proration":true}]}`)
	got, err := h.svc.PreviewChange(ctx, h.actor, h.orgID, service.ChangeToPreview{
		AddProductID: "secrets-manager", RemoveProductID: "pki", UpgradeProductID: "ssh", UpgradePlan: "pro",
		CommitmentChanges: []models.CommitmentChange{{DimensionKey: "identities", Quantity: 9}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if got.TotalDueNow != 15 || got.ProrationAmount != 12.5 || got.NextInvoiceTotal != 90 || *got.ProrationDate != 1800000000 ||
		got.ToPlanVersionID != nil || got.Lines[0].Amount != 12.5 || !got.Lines[0].Proration {
		t.Fatalf("got %+v", got)
	}
	want := map[string]any{
		"upgrade": map[string]any{"productId": "ssh", "plan": "pro"},
		"add": []any{map[string]any{"productId": "secrets-manager", "plan": "pro", "cadence": "monthly",
			"declaredUsage": map[string]any{"identities": 7.0}}},
		"remove":            []any{"pki"},
		"commitmentChanges": []any{map[string]any{"dimensionKey": "identities", "quantity": 9.0}},
	}
	if body := lastBody(t, h.server); !reflect.DeepEqual(body, want) {
		t.Fatalf("got %v", body)
	}
	if len(h.plans.Refreshes()) != 0 {
		t.Fatal("a preview changes nothing")
	}
	_, err = h.svc.PreviewChange(ctx, h.actor, h.orgID, service.ChangeToPreview{})
	wantAPIError(t, err, 400, "Provide a product to add, remove or upgrade, or a commitment change")
}

func TestUpgradeProduct(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	stale := h.now.Add(-16 * time.Minute).Unix()
	_, err := h.svc.UpgradeProduct(ctx, h.actor, h.orgID, service.Upgrade{ProductID: "ssh", Plan: "pro", ProrationDate: &stale})
	wantAPIError(t, err, 400, "This quote is no longer current. Review the updated total and confirm again.")
	if len(h.server.Calls()) != 0 {
		t.Fatal("a stale quote charges nothing")
	}

	h.server.Answer(http.MethodPost, "/subscription/upgrade", 200, `{"outcome":"upgraded","subscriptionId":"sub_1","fromPlanKey":"pro","toPlanKey":"advanced"}`)
	fresh := h.now.Unix()
	got, err := h.svc.UpgradeProduct(ctx, h.actor, h.orgID, service.Upgrade{ProductID: "ssh", Plan: "advanced", ExpectedPlanVersionID: "pv_1", ProrationDate: &fresh})
	if err != nil || *got != (service.ChangeOutcome{Outcome: "upgraded", SubscriptionID: "sub_1", FromPlanKey: "pro", ToPlanKey: "advanced"}) {
		t.Fatalf("got %+v, %v", got, err)
	}
	if !reflect.DeepEqual(h.plans.Refreshes(), []billingtest.Refresh{{OrgID: h.orgID, AfterBillingChange: true}}) {
		t.Fatalf("got %v", h.plans.Refreshes())
	}
}

func TestChangeCommitmentsAndRemoveProduct(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	_, err := h.svc.ChangeCommitments(ctx, h.actor, h.orgID, "ssh", nil)
	wantAPIError(t, err, 400, "Provide at least one commitment change")

	h.server.Answer(http.MethodPut, "/subscription/commitments", 200, `{"outcome":"subscription_updated","subscriptionId":"sub_1"}`)
	got, err := h.svc.ChangeCommitments(ctx, h.actor, h.orgID, "ssh", []models.CommitmentChange{{DimensionKey: "identities", Quantity: 4}})
	if err != nil || got.Outcome != "subscription_updated" || got.SubscriptionID != "sub_1" {
		t.Fatalf("got %+v, %v", got, err)
	}
	want := map[string]any{"productId": "ssh", "region": "us", "dimensions": []any{map[string]any{"dimensionKey": "identities", "quantity": 4.0}}}
	if body := lastBody(t, h.server); !reflect.DeepEqual(body, want) {
		t.Fatalf("got %v", body)
	}

	h.server.Answer(http.MethodDelete, "/subscription/products/a%2Fb", 200, `{"outcome":"subscription_updated","subscriptionId":"sub_2"}`)
	subscriptionID, err := h.svc.RemoveProduct(ctx, h.actor, h.orgID, "a/b")
	if err != nil || subscriptionID != "sub_2" || len(h.plans.Refreshes()) != 2 || h.plans.Refreshes()[1].Checkout {
		t.Fatalf("got %q, %v, %v", subscriptionID, err, h.plans.Refreshes())
	}
}

func TestTrials(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.server.Answer(http.MethodPost, "/billing/trial", http.StatusPaymentRequired, `{"outcome":"awaiting_card","card_setup_url":"https://checkout.stripe.com/setup"}`)
	outcome, cardSetupURL, err := h.svc.StartTrial(ctx, h.actor, h.orgID, service.TrialStart{ProductID: "secrets-manager", Plan: "pro"})
	if err != nil || outcome != "awaiting_card" || cardSetupURL != "https://checkout.stripe.com/setup" {
		t.Fatalf("got %q %q %v", outcome, cardSetupURL, err)
	}
	want := map[string]any{
		"product_key": "secrets-manager", "plan_key": "pro", "name": "Acme", "region": "us",
		"declaredUsage": map[string]any{"identities": 7.0},
		"returnUrl":     "https://app.infisical.com/organizations/" + h.orgID + "/billing",
	}
	if body := lastBody(t, h.server); !reflect.DeepEqual(body, want) {
		t.Fatalf("got %v", body)
	}
	if !h.plans.Refreshes()[0].Checkout {
		t.Fatal("card setup revalidates over the checkout window")
	}

	h.server.Answer(http.MethodPost, "/billing/trial", 200, `{"outcome":"trial_started"}`)
	if _, _, err := h.svc.StartTrial(ctx, h.actor, h.orgID, service.TrialStart{ProductID: "unknown", Plan: "pro"}); err != nil {
		t.Fatal(err)
	}
	if _, declared := lastBody(t, h.server)["declaredUsage"]; declared || h.plans.Refreshes()[1].Checkout {
		t.Fatal("an unresolved product declares no usage, and a granted trial revalidates in place")
	}

	h.server.Answer(http.MethodPost, "/billing/trial/cancel", 200, `{"outcome":"trial_completed"}`)
	if outcome, err := h.svc.CancelTrial(ctx, h.actor, h.orgID, "secrets-manager"); err != nil || outcome != "trial_completed" {
		t.Fatalf("got %q, %v", outcome, err)
	}

	confirm := "/subscription/trials/confirm-payment"
	h.server.Answer(http.MethodPost, confirm, 200, `{"outcome":"checkout_created","checkoutUrl":"javascript:alert(1)"}`)
	_, _, err = h.svc.ConfirmTrialPayment(ctx, h.actor, h.orgID, "")
	wantAPIError(t, err, 400, "We couldn't get a secure checkout link. Please try again or contact support.")
	h.server.Answer(http.MethodPost, confirm, 200, `{"outcome":"payment_action_required","paymentUrl":"https://invoice.stripe.com/i/1"}`)
	if outcome, redirect, err := h.svc.ConfirmTrialPayment(ctx, h.actor, h.orgID, ""); err != nil || outcome != "payment_action_required" || redirect != "https://invoice.stripe.com/i/1" {
		t.Fatalf("got %q %q %v", outcome, redirect, err)
	}
	h.server.Answer(http.MethodPost, confirm, 200, `{"outcome":"upgraded"}`)
	if outcome, redirect, err := h.svc.ConfirmTrialPayment(ctx, h.actor, h.orgID, ""); err != nil || outcome != "upgraded" || redirect != "" {
		t.Fatalf("got %q %q %v", outcome, redirect, err)
	}
}

func TestPlanReadsAndCatalog(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	// Any member reads the plan, even of a sub-org and with no Billing permission.
	h.perms.Actions[h.subOrg] = nil
	if _, err := h.svc.OrgPlan(ctx, h.actor, h.subOrg, true); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(h.plans.Refreshes(), []billingtest.Refresh{{OrgID: h.orgID}}) {
		t.Fatalf("the root org's plan is refreshed: %v", h.plans.Refreshes())
	}
	_, err := h.svc.OrgPlan(ctx, h.actor, uuid.NewString(), false)
	wantAPIError(t, err, http.StatusForbidden, "")

	products, err := h.svc.Catalog(ctx, h.actor, h.orgID)
	if err != nil || len(products) != 1 || len(products[0].Plans) != 2 {
		t.Fatalf("got %+v, %v", products, err)
	}
	// On cloud an instance admin gets no reach into other orgs.
	h.actor.IsSuperAdmin = true
	other := uuid.NewString()
	_, err = h.svc.Catalog(ctx, h.actor, other)
	wantAPIError(t, err, http.StatusForbidden, "")
	wantAPIError(t, h.svc.RefreshEntitlements(ctx, h.actor, other), http.StatusForbidden, "")

	selfHosted := newHarness(t, func(deps *service.Deps) { deps.Config.IsCloud = false })
	selfHosted.actor.IsSuperAdmin = true
	if _, err := selfHosted.svc.Catalog(ctx, selfHosted.actor, other); err != nil {
		t.Fatalf("a self-hosted instance admin reads any org's catalog: %v", err)
	}
	wantAPIError(t, selfHosted.svc.RefreshEntitlements(ctx, selfHosted.actor, other), http.StatusForbidden, "")
}
