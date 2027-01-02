package models

import (
	"encoding/json"
	"testing"
	"time"
)

const catalogJSON = `{"products":[{
  "id":"secrets-manager","name":"Secrets Manager","addon":false,"deprecated":true,
  "deprecationReason":"Replaced","deprecationDate":1800086400,
  "dimensions":[
    {"key":"identities","label":"Identities","noun":"identity","billingType":"per_resource"},
    {"key":"secret_reads","label":"Reads","noun":"read","billingType":"metered","aggregation":"sum"}],
  "plans":[
    {"tier":"free","name":"Free","selfServe":true,"salesLed":false,"prices":[]},
    {"tier":"pro","name":"Pro","selfServe":true,"salesLed":false,"trialDays":14,"basePriceMonthlyCents":1000,"prices":[
      {"dimensionKey":"identities","cadence":"monthly","unitAmountCents":1800,"includedQuantity":5},
      {"dimensionKey":"identities","cadence":"annual","kind":"per_unit","unitAmountCents":1500},
      {"dimensionKey":"secret_reads","cadence":"monthly","unitAmountCents":1,"tiersMode":"volume",
       "tiers":[{"upTo":1000,"unitAmountDecimal":"0.5","flatAmountCents":200},{"upTo":null,"unitAmountDecimal":"0.25"}]},
      {"dimensionKey":"identities","cadence":"monthly","kind":"mystery","unitAmountCents":9}]},
    {"tier":"enterprise","name":"Enterprise","selfServe":false,"salesLed":true,"prices":[]},
    {"tier":"legacy","name":"Legacy","selfServe":false,"salesLed":false,"prices":[]}],
  "comparison":[{"label":"SSO","cells":[{"tier":"pro","value":false},{"tier":"enterprise","value":"SAML"}]}],
  "includes":["RBAC"]}]}`

func TestCatalog_SelfServePurchase(t *testing.T) {
	catalog, err := ParseCatalog(json.RawMessage(catalogJSON))
	if err != nil {
		t.Fatal(err)
	}
	if catalog.FindProduct("pki") != nil || (*Catalog)(nil).FindProduct("x") != nil {
		t.Fatal("an unsold product is not found")
	}
	product := catalog.FindProduct("secrets-manager")
	if plan := product.SelfServePlan(""); plan == nil || plan.Tier != "pro" {
		t.Fatalf("the paid self-serve plan is the default, got %+v", plan)
	}
	if product.SelfServePlan("enterprise") != nil {
		t.Fatal("a sales-led plan cannot be bought self-serve")
	}
	if plan := product.SelfServePlan("free"); plan == nil || plan.SellsAt(CadenceMonthly) {
		t.Fatal("the free tier is self-serve but sells at no cadence")
	}
	pro := product.SelfServePlan("pro")
	if !pro.SellsAt(CadenceMonthly) || !pro.SellsAt(CadenceAnnual) {
		t.Fatal("pro sells at both cadences")
	}
	monthly := pro.PerUnitPrices(CadenceMonthly, product.Dimensions)
	if len(monthly) != 1 || monthly[0].DimensionKey != "identities" || *monthly[0].IncludedQuantity != 5 {
		t.Fatalf("metered and unknown-kind prices are not buyer-set quantities: %+v", monthly)
	}
}

func TestCatalogProduct_View(t *testing.T) {
	catalog, _ := ParseCatalog(json.RawMessage(catalogJSON))
	now := time.Unix(1800000000, 0)
	view := catalog.Products[0].View(now)
	if view.Icon != "box" || view.Color != "#6b7280" || !view.Deprecated {
		t.Fatalf("got %+v", view)
	}
	if view.Deprecation == nil || *view.Deprecation.Date != "January 16, 2027" || *view.Deprecation.DaysLeft != 1 || view.Deprecation.Reason != "Replaced" {
		t.Fatalf("got %+v", view.Deprecation)
	}
	if len(view.Plans) != 2 || view.Plans[0].Tier != "pro" || view.Plans[1].Tier != "enterprise" {
		t.Fatalf("only paid self-serve and sales-led plans are offered: %+v", view.Plans)
	}
	pro := view.Plans[0]
	if pro.TrialDays != 14 || pro.Base == nil || pro.Base.Monthly != 10 || pro.Base.Annual != 0 || len(pro.Dims) != 2 {
		t.Fatalf("got %+v", pro)
	}
	identities, reads := pro.Dims[0], pro.Dims[1]
	if identities.Monthly != 18 || identities.Annual != 15 || identities.Included != 5 || identities.MeteredMonthly || identities.Bands != nil {
		t.Fatalf("got %+v", identities)
	}
	if !reads.MeteredMonthly || reads.MeteredAnnual || reads.Aggregation != "sum" || reads.Bands == nil || reads.Bands.Mode != "volume" {
		t.Fatalf("got %+v", reads)
	}
	first, last := reads.Bands.Tiers[0], reads.Bands.Tiers[1]
	if *first.UpTo != 1000 || first.UnitPrice != 0.005 || first.FlatFee != 2 || last.UpTo != nil || last.UnitPrice != 0.0025 {
		t.Fatalf("got %+v", reads.Bands.Tiers)
	}
	if view.Compare[0].Cells["pro"] != false || view.Compare[0].Cells["enterprise"] != "SAML" {
		t.Fatalf("got %+v", view.Compare)
	}
}

func TestDates(t *testing.T) {
	now := time.Unix(1800000000, 0)
	at := 1800000000.0 + 36*3600
	if *LongDate(&at) != "January 16, 2027" || *ShortDate(&at) != "Jan 16" || LongDate(nil) != nil {
		t.Fatalf("got %s / %s", *LongDate(&at), *ShortDate(&at))
	}
	if *DaysUntil(&at, now) != 2 || *DaysSince(&at, now) != 0 {
		t.Fatal("days left round up and never go negative")
	}
	past := 1800000000.0 - 36*3600
	if *DaysUntil(&past, now) != 0 || *DaysSince(&past, now) != 1 {
		t.Fatal("days gone round down")
	}
	if *LongDateFromISO("2026-08-16T00:00:00.000Z") != "August 16, 2026" || LongDateFromISO("nope") != nil || LongDateFromISO("") != nil {
		t.Fatal("ISO dates")
	}
	for raw, ok := range map[string]bool{`1800086400`: true, `1800086400000`: true, `"2027-01-16T00:00:00Z"`: true, `null`: false, `"x"`: false, ``: false} {
		sunset, got := parseSunset(json.RawMessage(raw))
		if got != ok || (ok && longFromTime(sunset) != "January 16, 2027") {
			t.Errorf("parseSunset(%s) = %v, %v", raw, sunset, got)
		}
	}
}
