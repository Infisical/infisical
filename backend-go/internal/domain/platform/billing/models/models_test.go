package models

import (
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

func TestReturnURL(t *testing.T) {
	tests := []struct {
		name, siteURL, returnPath, want string
		fails                           bool
	}{
		{name: "return path on the site", siteURL: "https://app.infisical.com", returnPath: "/organizations/o1/billing?tab=plans", want: "https://app.infisical.com/organizations/o1/billing?tab=plans"},
		{name: "no return path falls back to the billing page", siteURL: "https://app.infisical.com", want: "https://app.infisical.com/organizations/o1/billing"},
		{name: "a return path that is not a path falls back", siteURL: "https://app.infisical.com", returnPath: "https://evil.example", want: "https://app.infisical.com/organizations/o1/billing"},
		{name: "another origin is refused", siteURL: "https://app.infisical.com", returnPath: "//evil.example/x", fails: true},
		{name: "no site URL", fails: true},
		{name: "a site URL that is not a URL", siteURL: "not a url", fails: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := ReturnURL(tt.siteURL, "o1", tt.returnPath)
			if tt.fails {
				var apiErr *errutil.Error
				if !errors.As(err, &apiErr) || apiErr.Status != 500 || apiErr.Message != "Failed to build a billing return URL" {
					t.Fatalf("got %q, %v", got, err)
				}
				return
			}
			if err != nil || got != tt.want {
				t.Fatalf("got %q, %v", got, err)
			}
		})
	}
}

func TestHTTPSLink(t *testing.T) {
	if link, ok := HTTPSLink("https://invoice.stripe.com/i/1"); !ok || link != "https://invoice.stripe.com/i/1" {
		t.Fatalf("got %q %v", link, ok)
	}
	for _, refused := range []string{"", "http://invoice.stripe.com", "javascript:alert(1)", "not a url", "https://"} {
		if _, ok := HTTPSLink(refused); ok {
			t.Errorf("%q must be dropped", refused)
		}
	}
}

func TestAssertQuoteCurrent(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	at := func(offset time.Duration) *int64 {
		unix := now.Add(offset).Unix()
		return &unix
	}
	for name, date := range map[string]*int64{"no quote": nil, "fresh": at(-time.Minute), "at the age limit": at(-15 * time.Minute), "slightly ahead": at(time.Minute)} {
		if err := AssertQuoteCurrent(date, now); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	for name, date := range map[string]*int64{"stale": at(-15*time.Minute - time.Second), "too far ahead": at(61 * time.Second)} {
		var apiErr *errutil.Error
		if err := AssertQuoteCurrent(date, now); !errors.As(err, &apiErr) || apiErr.Status != 400 ||
			apiErr.Message != "This quote is no longer current. Review the updated total and confirm again." {
			t.Errorf("%s: got %v", name, err)
		}
	}
}

func TestMoneyAndCadence(t *testing.T) {
	if Dollars(1999) != 19.99 || Dollars(0) != 0 || DollarsOrNil(nil) != nil {
		t.Fatal("cents are shown as dollars; not priced stays nil")
	}
	if zero := 0.0; *DollarsOrNil(&zero) != 0 {
		t.Fatal("free is 0, not nil")
	}
	if CadenceOrMonthly("annual") != CadenceAnnual || CadenceOrMonthly("") != CadenceMonthly || CadenceOrMonthly("weekly") != CadenceMonthly {
		t.Fatal("anything but annual bills monthly")
	}
	if CadenceOrNil("") != nil || CadenceOrNil("weekly") != nil || *CadenceOrNil("monthly") != CadenceMonthly || *CadenceOrNil("annual") != CadenceAnnual {
		t.Fatal("an unknown cadence is nil")
	}
}

func TestLineItemFromUsage(t *testing.T) {
	five := 5
	counted := []CountedDimension{
		{DimensionKey: "identities", Present: &five, Included: 2},
		{DimensionKey: "active_certs", Present: nil, Included: 10},
	}
	monthly := LineItemFromUsage("pro", CadenceMonthly, counted, map[string]int{"identities": 50})
	if monthly.Quantities != nil || !reflect.DeepEqual(monthly.DeclaredUsage, map[string]int{"identities": 5}) {
		t.Fatalf("monthly sends no commitment and declares only metered usage: %+v", monthly)
	}
	annual := LineItemFromUsage("pro", CadenceAnnual, counted, map[string]int{"identities": 50})
	if !reflect.DeepEqual(annual.Quantities, map[string]int{"identities": 50, "active_certs": 10}) ||
		!reflect.DeepEqual(annual.DeclaredUsage, map[string]int{"identities": 5}) {
		t.Fatalf("got %+v", annual)
	}
	if seeded := LineItemFromUsage("pro", CadenceAnnual, counted, nil); seeded.Quantities["identities"] != 5 {
		t.Fatalf("without a commitment the present count is committed: %+v", seeded)
	}
}

func TestNewChangePreview(t *testing.T) {
	refusals := []struct {
		add, remove, upgradeProduct, upgradePlan, message string
	}{
		{message: "Provide a product to add, remove or upgrade, or a commitment change"},
		{upgradeProduct: "pki", message: "Provide the plan to upgrade to"},
		{add: "pki", upgradeProduct: "pki", upgradePlan: "pro", message: "A plan change cannot be combined with adding or removing the same product"},
		{remove: "pki", upgradeProduct: "pki", upgradePlan: "pro", message: "A plan change cannot be combined with adding or removing the same product"},
	}
	for _, tt := range refusals {
		_, err := NewChangePreview(tt.add, tt.remove, nil, tt.upgradeProduct, tt.upgradePlan)
		var apiErr *errutil.Error
		if !errors.As(err, &apiErr) || apiErr.Status != 400 || apiErr.Message != tt.message {
			t.Errorf("want %q, got %v", tt.message, err)
		}
	}
	preview, err := NewChangePreview("ssh", "", []CommitmentChange{{DimensionKey: "identities", Quantity: 3}}, "pki", "pro")
	if err != nil || preview.AddProductID != "ssh" || *preview.Upgrade != (PlanUpgrade{ProductID: "pki", Plan: "pro"}) || len(preview.CommitmentChanges) != 1 {
		t.Fatalf("got %+v, %v", preview, err)
	}
}
