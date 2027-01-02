package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
)

const subscriptionJSON = `{"status":"active","capabilities":{"checkoutFrozen":true},
 "billing":{"monthlyRecurringCents":4500,"annualRecurringCents":120000,"nextChargeAt":1800086400,
  "lines":[{"productKey":"secrets-manager","cadence":"monthly","amountCents":4500,"usageBased":true,"currentPeriodEnd":1800086400,"estimatedAmountCents":250},
           {"productKey":"pki","cadence":"annual","amountCents":120000,"currentPeriodEnd":1830000000}]},
 "payment":{"state":"failed","actionUrl":"https://pay.example/inv"},
 "items":[{"productId":"secrets-manager","plan":"pro","amount":4500,"status":"active",
   "dimensions":[{"key":"identities","unit":"identity","cadence":"annual","used":12,"limit":10,"committed":10,"committedRateCents":1500,"onDemandRateCents":2000,"commitAvailable":true}]},
  {"productId":"pki","plan":"advanced","limits":{"b":10,"a":5},"quantities":{"a":5,"b":1},"trialPlanPaymentDueAt":1800500000}]}`

func overviewJSON(t *testing.T, h *harness) map[string]any {
	t.Helper()
	overview, err := h.svc.Overview(context.Background(), h.actor, h.orgID)
	if err != nil {
		t.Fatalf("Overview: %v", err)
	}
	encoded, err := json.Marshal(overview)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	return decoded
}

func TestOverview_Subscribed(t *testing.T) {
	h := newHarness(t)
	h.server.Answer(http.MethodGet, "/subscription", 200, subscriptionJSON)
	h.server.Answer(http.MethodGet, "/billing/profile", 200, `{"payment":{"brand":"visa","last4":"4242","expMonth":4,"expYear":2030},
	 "billingDetails":{"name":"Acme","email":"billing@acme.test"},"invoices":[{"id":"in_1","number":"A-1","date":1800000000,"amount":4500,"paid":true}]}`)
	h.server.Answer(http.MethodGet, "/billing/trials", 200, `{"trials":[{"product_key":"pki","outcome":"converted","ended_at":1799913600},{"product_key":"pki","outcome":"active"}]}`)
	h.server.Entitlements = &licenseserver.Entitlements{
		Products: []licenseserver.EntitlementProduct{{ProductKey: "secrets-manager"}, {ProductKey: "kms"}},
		Features: map[string]licenseserver.EntitlementFeature{"scanning": {FromProduct: "secret-scanning"}},
	}

	overview := overviewJSON(t, h)
	for key, want := range map[string]any{
		"isCloud": true, "mode": "self-serve", "subState": "active", "planName": "Pro",
		"checkoutFrozen": true, "selfServe": true, "onDemandAmount": 40.0,
	} {
		if overview[key] != want {
			t.Errorf("%s = %v, want %v", key, overview[key], want)
		}
	}
	billing := overview["billing"].(map[string]any)
	if billing["monthlyRecurring"] != 45.0 || billing["annualCommitted"] != 1200.0 || billing["activeProductCount"] != 4.0 {
		t.Errorf("billing = %v", billing)
	}
	next := billing["nextCharge"].(map[string]any)
	if next["amount"] != 45.0 || next["cadence"] != "monthly" || next["hasUsage"] != true || next["estimatedUsage"] != 2.5 {
		t.Errorf("nextCharge = %v", next)
	}
	if alert := overview["paymentAlert"].(map[string]any); alert["state"] != "failed" || alert["actionUrl"] != "https://pay.example/inv" {
		t.Errorf("paymentAlert = %v", alert)
	}
	if due := overview["trialPaymentDue"].(map[string]any); due["dueAt"] == "" || len(due["productKeys"].([]any)) != 1 {
		t.Errorf("trialPaymentDue = %v", due)
	}
	if invoices := overview["invoices"].([]any); len(invoices) != 1 || invoices[0].(map[string]any)["amount"] != 45.0 || invoices[0].(map[string]any)["pdfUrl"] != "" {
		t.Errorf("invoices = %v", invoices)
	}
	if details := overview["billingDetails"].(map[string]any); details["address"] != nil || len(details["taxIds"].([]any)) != 0 {
		t.Errorf("billingDetails = %v", details)
	}
	if keys := overview["trialedProductKeys"].([]any); len(keys) != 1 || keys[0] != "pki" {
		t.Errorf("trialedProductKeys = %v", keys)
	}

	entitlements := overview["entitlements"].(map[string]any)
	secrets := entitlements["secrets-manager"].(map[string]any)
	if secrets["cadence"] != "annual" || secrets["amount"] != 45.0 || secrets["used"] != 12.0 || secrets["limit"] != 10.0 {
		t.Errorf("secrets-manager = %v", secrets)
	}
	dimension := secrets["dimensions"].([]any)[0].(map[string]any)
	// The catalog names the dimension; the overage is (12 used - 10 committed) * $20.
	if dimension["onDemandAmount"] != 40.0 || dimension["committedRate"] != 15.0 || dimension["unit"] != "identity" {
		t.Errorf("dimension = %v", dimension)
	}
	if _, has := dimension["usage"]; has {
		t.Errorf("a per-resource dimension carries no metered usage: %v", dimension)
	}
	// Without dimensions the limits map decides, each limit against its own quantity: a is full.
	if pki := entitlements["pki"].(map[string]any); pki["used"] != 5.0 || pki["limit"] != 5.0 || pki["cadence"] != nil {
		t.Errorf("pki = %v", pki)
	}
	if kms := entitlements["kms"].(map[string]any); kms["entitled"] != true || kms["isTrialing"] != false {
		t.Errorf("kms = %v", kms)
	}
	if scanning := entitlements["secret-scanning"].(map[string]any); len(scanning) != 1 {
		t.Errorf("a product only a feature points at carries only entitled: %v", scanning)
	}
}

func TestOverview_DegradesExceptForTheSubscription(t *testing.T) {
	h := newHarness(t)
	outage := errors.New("license server unreachable")
	h.server.Answer(http.MethodGet, "/subscription", 404, `{}`)
	h.server.Fail(http.MethodGet, "/billing/profile", outage)
	h.server.Fail(http.MethodGet, "/billing/trials", outage)

	overview := overviewJSON(t, h)
	if overview["subState"] != "no-subscription" || overview["planName"] != "Free" || overview["payment"] != nil || overview["billingDetails"] != nil {
		t.Errorf("overview = %v", overview)
	}
	for _, key := range []string{"invoices", "trials", "trialedProductKeys"} {
		if list, ok := overview[key].([]any); !ok || len(list) != 0 {
			t.Errorf("%s = %v, want an empty list", key, overview[key])
		}
	}
	if entitlements, ok := overview["entitlements"].(map[string]any); !ok || len(entitlements) != 0 {
		t.Errorf("entitlements = %v", overview["entitlements"])
	}

	h.server.Fail(http.MethodGet, "/subscription", outage)
	if _, err := h.svc.Overview(context.Background(), h.actor, h.orgID); !errors.Is(err, outage) {
		t.Fatalf("a failed subscription read must fail the page, got %v", err)
	}
}

func TestOverview_Rejections(t *testing.T) {
	h := newHarness(t)
	h.perms.Actions[h.orgID] = nil
	_, err := h.svc.Overview(context.Background(), h.actor, h.orgID)
	wantAPIError(t, err, http.StatusForbidden, "")
	if calls := h.server.Calls(); len(calls) != 0 {
		t.Fatalf("the License Server was called before the permission check: %v", calls)
	}

	h = newHarness(t)
	_, err = h.svc.Overview(context.Background(), h.actor, h.subOrg)
	wantAPIError(t, err, http.StatusForbidden, "Child organization cannot do this operation")
}
