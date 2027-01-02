package licenseserver

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"github.com/infisical/api/internal/platform/egress"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/platform/errutil"
)

var discardLogger = slog.New(slog.NewTextHandler(io.Discard, nil))

func servicePEM(t *testing.T) (string, *rsa.PublicKey) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	block := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})
	return strings.ReplaceAll(string(block), "\n", `\n`), &key.PublicKey
}

func cloudClient(t *testing.T, handler http.HandlerFunc) (*Client, *rsa.PublicKey) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	key, publicKey := servicePEM(t)
	return New(discardLogger, Config{Egress: egress.Policy{AllowInternal: true}, ServerURL: server.URL, ServiceKey: key, Region: "us", IsDevelopment: true}), publicKey
}

func selfHostedClient(t *testing.T, handler http.HandlerFunc) *Client {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return New(discardLogger, Config{
		Egress: egress.Policy{AllowInternal: true}, ServerURL: server.URL, LicenseKey: "license-key", IsDevelopment: true,
		InstanceOrgID: func(context.Context) (string, error) { return "org-oldest", nil },
	})
}

func TestNew_Dormant(t *testing.T) {
	cases := map[string]Config{
		"offline license":      {ServerURL: "https://ls.example", LicenseKey: "k", IsOffline: true},
		"no server url":        {ServiceKey: "k"},
		"cloud without a key":  {ServerURL: "https://ls.example"},
		"cloud with a bad url": {ServerURL: "ftp://ls.example", ServiceKey: "k"},
	}
	for name, cfg := range cases {
		t.Run(name, func(t *testing.T) {
			client := New(discardLogger, cfg)
			if client.IsEnabled() || client.CanReportUsage() {
				t.Fatal("client must stay dormant")
			}
			if got := client.GetEntitlements(context.Background(), EntitlementOrg{ID: "org"}); got != nil {
				t.Fatal("a dormant client has no entitlements")
			}
			if _, _, err := client.Billing(context.Background(), BillingRequest{Method: http.MethodGet, OrgID: "org"}); err == nil {
				t.Fatal("a dormant client must refuse billing")
			}
			if outcome, err := client.ReportSnapshot(context.Background(), "org", UsageSnapshot{}); outcome != SnapshotReported || err != nil {
				t.Fatalf("a dormant client reports nothing and says so: %v %v", outcome, err)
			}
		})
	}
}

func TestNew_UsageOnlyOverHTTPS(t *testing.T) {
	key, _ := servicePEM(t)
	if New(discardLogger, Config{ServerURL: "http://ls.example", ServiceKey: key}).CanReportUsage() {
		t.Fatal("usage must not leave over http outside development")
	}
	if !New(discardLogger, Config{ServerURL: "https://ls.example", ServiceKey: key}).CanReportUsage() {
		t.Fatal("usage must be reported over https")
	}
}

func TestGetEntitlements_Cloud(t *testing.T) {
	var gotPath, gotQuery, gotAuth string
	client, publicKey := cloudClient(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotQuery, gotAuth = r.URL.Path, r.URL.RawQuery, r.Header.Get("Authorization")
		_, _ = w.Write([]byte(`{"slug":"pro","features":{"rbac":{"value":true}}}`))
	})
	got := client.GetEntitlements(context.Background(), EntitlementOrg{ID: "org/1", Name: "Acme Inc", Slug: "acme"})
	if got == nil || *got.Slug != "pro" || got.Features["rbac"].Value != true {
		t.Fatalf("got %+v", got)
	}
	if gotPath != "/v1/organizations/org/1/entitlements" || gotQuery != "org_name=Acme+Inc&org_slug=acme&region=us" {
		t.Fatalf("path %q query %q", gotPath, gotQuery)
	}
	claims := jwt.RegisteredClaims{}
	if _, err := jwt.ParseWithClaims(strings.TrimPrefix(gotAuth, "Bearer "), &claims, func(*jwt.Token) (any, error) { return publicKey, nil },
		jwt.WithValidMethods([]string{"RS256"}), jwt.WithIssuer("infisical-cloud"), jwt.WithAudience("infisical-license-server"), jwt.WithSubject("infisical-cloud")); err != nil {
		t.Fatalf("service token: %v", err)
	}
	if ttl := claims.ExpiresAt.Sub(claims.IssuedAt.Time); ttl != 2*time.Minute {
		t.Fatalf("ttl = %v", ttl)
	}
}

func TestGetEntitlements_FailuresAreNil(t *testing.T) {
	for name, handler := range map[string]http.HandlerFunc{
		"server error": func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) },
		"unreadable body": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"features":{"rbac":{"value":{}}}}`))
		},
		"redirect": func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "https://elsewhere.example", 302) },
	} {
		t.Run(name, func(t *testing.T) {
			client, _ := cloudClient(t, handler)
			if got := client.GetEntitlements(context.Background(), EntitlementOrg{ID: "org"}); got != nil {
				t.Fatalf("got %+v", got)
			}
		})
	}
}

func TestSelfHosted_ExchangesKeyAndRenewsOn401(t *testing.T) {
	var logins, entitlementCalls atomic.Int32
	client := selfHostedClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth/v1/license-login":
			body, _ := io.ReadAll(r.Body)
			if r.Header.Get("X-API-KEY") != "license-key" || string(body) != `{"org_id":"org-oldest"}` {
				t.Errorf("login: key %q body %s", r.Header.Get("X-API-KEY"), body)
			}
			n := logins.Add(1)
			_, _ = w.Write([]byte(`{"token":"token-` + string(rune('0'+n)) + `"}`))
		case "/v1/entitlements":
			entitlementCalls.Add(1)
			if r.Header.Get("Authorization") == "Bearer token-1" {
				w.WriteHeader(401)
				return
			}
			_, _ = w.Write([]byte(`{"features":{}}`))
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
		}
	})
	if got := client.GetEntitlements(context.Background(), EntitlementOrg{ID: SelfHostedLicenseOrgID}); got == nil {
		t.Fatal("entitlements must be read after renewing the refused token")
	}
	if logins.Load() != 2 || entitlementCalls.Load() != 2 {
		t.Fatalf("logins %d, entitlement calls %d", logins.Load(), entitlementCalls.Load())
	}
	if got := client.GetEntitlements(context.Background(), EntitlementOrg{ID: SelfHostedLicenseOrgID}); got == nil || logins.Load() != 2 {
		t.Fatalf("the renewed token must be reused (logins %d)", logins.Load())
	}
	if _, _, err := client.Billing(context.Background(), BillingRequest{Method: http.MethodGet, OrgID: "org"}); err == nil ||
		err.Error() != "license-client: billing isn't available for self-hosted licenses" {
		t.Fatalf("billing on self-hosted: %v", err)
	}
}

func TestBilling_Errors(t *testing.T) {
	t.Run("a 4xx keeps the License Server's reason, worded by its code", func(t *testing.T) {
		client, _ := cloudClient(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("x-request-id", "req-1")
			w.WriteHeader(409)
			_, _ = w.Write([]byte(`{"message":"raw","details":{"code":"past_due"}}`))
		})
		_, _, err := client.Billing(context.Background(), BillingRequest{Method: http.MethodPost, OrgID: "org", Suffix: "/subscription/products", Body: map[string]string{"a": "b"}})
		var apiErr *errutil.Error
		if !errors.As(err, &apiErr) || apiErr.Status != 400 || apiErr.Name != "LicenseServerError" ||
			apiErr.Message != "license-client: [licenseRequestId=req-1] There's an unpaid invoice on your account. Resolve payment before making changes." {
			t.Fatalf("got %+v", err)
		}
		if details, _ := json.Marshal(apiErr.Details); string(details) != `{"code":"past_due"}` {
			t.Fatalf("details %s", details)
		}
	})
	t.Run("a 5xx is ours", func(t *testing.T) {
		client, _ := cloudClient(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) })
		_, _, err := client.Billing(context.Background(), BillingRequest{Method: http.MethodGet, OrgID: "org", Suffix: "/cloud-plan"})
		var apiErr *errutil.Error
		if !errors.As(err, &apiErr) || apiErr.Status != 500 || apiErr.Message != "license-client: [licenseRequestId=unknown] Billing service error" {
			t.Fatalf("got %+v", err)
		}
	})
	t.Run("an accepted status is returned", func(t *testing.T) {
		client, _ := cloudClient(t, func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(402)
			_, _ = w.Write([]byte(`{"outcome":"awaiting_card"}`))
		})
		raw, status, err := client.Billing(context.Background(), BillingRequest{Method: http.MethodPost, OrgID: "org", Suffix: "/billing/trial", AcceptStatus: []int{402}})
		if err != nil || status != 402 || string(raw) != `{"outcome":"awaiting_card"}` {
			t.Fatalf("got %s %d %v", raw, status, err)
		}
	})
	t.Run("a missing subscription is nil", func(t *testing.T) {
		client, _ := cloudClient(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(404) })
		if raw, err := client.Subscription(context.Background(), "org"); raw != nil || err != nil {
			t.Fatalf("got %s %v", raw, err)
		}
	})
}

func TestReportSnapshot(t *testing.T) {
	observedAt := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	snapshot := UsageSnapshot{DimensionKey: "identities", Value: 7, ObservedAt: observedAt, Source: UsageSourceCloud}
	cases := []struct {
		name    string
		status  int
		body    string
		want    SnapshotOutcome
		wantErr bool
	}{
		{"reported", 200, `{}`, SnapshotReported, false},
		{"no license is final", 404, `{"message":"license not found for org"}`, SnapshotNoLicense, false},
		{"unpriced dimension is final", 422, `{"error":"dimension is not priced by any active product on this license"}`, SnapshotNotPriced, false},
		{"another 404 retries", 404, `{"message":"route not found"}`, "", true},
		{"a server error retries", 500, ``, "", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var sent string
			client, _ := cloudClient(t, func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				sent = r.URL.Path + " " + string(body)
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			})
			got, err := client.ReportSnapshot(context.Background(), "org-1", snapshot)
			if got != tc.want || (err != nil) != tc.wantErr {
				t.Fatalf("got %q, %v", got, err)
			}
			want := `/v1/organizations/org-1/usage-snapshots {"snapshots":[{"dimension_key":"identities","idempotency_key":"cloud:org-1:identities:1772366400000","observed_at":"2026-03-01T12:00:00.000Z","source":"cloud","value":7}]}`
			if sent != want {
				t.Fatalf("sent %s", sent)
			}
		})
	}
}

func TestReportEvents(t *testing.T) {
	events := []MeteringEvent{{EventID: "e1", DimensionKey: "agent_vault_brokered_requests", Quantity: 2, OccurredAt: "2026-03-01T12:00:00.000Z"}}
	t.Run("counts accepted and deduped", func(t *testing.T) {
		client, _ := cloudClient(t, func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"results":[{"event_id":"e1","status":"accepted"},{"event_id":"e2","status":"deduped"}]}`))
		})
		got, err := client.ReportEvents(context.Background(), "org", events, UsageSourceCloud)
		if err != nil || got != (EventsOutcome{Accepted: 1, Deduped: 1}) {
			t.Fatalf("got %+v, %v", got, err)
		}
	})
	t.Run("a 422 is a final rejection", func(t *testing.T) {
		client, _ := cloudClient(t, func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(422)
			_, _ = w.Write([]byte(`{"message":"bad event"}`))
		})
		got, err := client.ReportEvents(context.Background(), "org", events, UsageSourceCloud)
		if err != nil || got != (EventsOutcome{Rejected: true, Reason: "422 bad event"}) {
			t.Fatalf("got %+v, %v", got, err)
		}
	})
	t.Run("a server error retries", func(t *testing.T) {
		client, _ := cloudClient(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(502) })
		if _, err := client.ReportEvents(context.Background(), "org", events, UsageSourceCloud); err == nil {
			t.Fatal("want an error so the queue retries")
		}
	})
}

func TestDeleteOrganization(t *testing.T) {
	var method, path string
	client, _ := cloudClient(t, func(w http.ResponseWriter, r *http.Request) {
		method, path = r.Method, r.URL.Path
		_, _ = w.Write([]byte(`{"licensesClosed":1,"canceledSubscriptionIds":["sub_1"],"commitmentForfeited":true}`))
	})
	got, err := client.DeleteOrganization(context.Background(), "org-1")
	if err != nil || got.LicensesClosed != 1 || !got.CommitmentForfeited || len(got.CanceledSubscriptionIDs) != 1 {
		t.Fatalf("got %+v, %v", got, err)
	}
	if method != http.MethodDelete || path != "/v1/organizations/org-1" {
		t.Fatalf("%s %s", method, path)
	}
}
