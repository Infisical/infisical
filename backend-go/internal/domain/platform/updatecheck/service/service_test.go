package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/updatecheck/service"
)

type fakeKeyStore struct {
	items map[string]string
	ttls  map[string]time.Duration
	err   error
}

func (k *fakeKeyStore) GetItem(_ context.Context, key string) (string, error) {
	return k.items[key], k.err
}

func (k *fakeKeyStore) SetItemWithExpiry(_ context.Context, key string, expiry time.Duration, value string) error {
	k.items[key], k.ttls[key] = value, expiry
	return k.err
}

// github answers each GitHub URL from a canned body and records what was asked.
type github struct {
	bodies   map[string]string
	requests []*http.Request
}

func (g *github) RoundTrip(req *http.Request) (*http.Response, error) {
	g.requests = append(g.requests, req)
	body, ok := g.bodies[req.URL.Path]
	if !ok {
		return nil, errors.New("network unreachable")
	}
	return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}}, nil
}

func newService(cfg service.Config, bodies map[string]string) (*service.Service, *fakeKeyStore, *github) {
	store := &fakeKeyStore{items: map[string]string{}, ttls: map[string]time.Duration{}}
	hub := &github{bodies: bodies}
	svc := service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{
		KeyStore: store, HTTP: &http.Client{Transport: hub}, Config: cfg,
	})
	return svc, store, hub
}

const (
	latestPath = "/repos/Infisical/infisical/releases/latest"
	cliPath    = "/repos/Infisical/cli/releases"
)

func TestRefresh_SelfHostedStoresLatestVersionAndCLIReleases(t *testing.T) {
	svc, store, hub := newService(service.Config{PlatformVersion: "v0.162.10"}, map[string]string{
		latestPath: `{"tag_name":"v0.163.0"}`,
		cliPath: `[
			{"tag_name":"v0.43.131","published_at":"2026-07-21T10:00:00Z","draft":false,"prerelease":false,"body":"fix #urgent"},
			{"tag_name":"v0.43.130","published_at":"2026-07-01T10:00:00Z","draft":false,"prerelease":false,"body":null},
			{"tag_name":"v0.44.0","published_at":"2026-07-22T10:00:00Z","draft":true,"prerelease":false},
			{"tag_name":"v0.44.0-rc1","published_at":"2026-07-22T10:00:00Z","draft":false,"prerelease":true},
			{"tag_name":"v0.43.129","published_at":"2026-06-01T10:00:00Z","prerelease":false},
			"junk"
		]`,
	})
	svc.Refresh(context.Background())

	if got := svc.AvailableUpdateVersion(context.Background()); got != "0.163.0" {
		t.Fatalf("available update = %q", got)
	}
	if store.ttls["update-check-latest-version"] != 14*24*time.Hour || store.ttls["update-check-cli-releases"] != 7*24*time.Hour {
		t.Fatalf("ttls = %v", store.ttls)
	}
	want := `[{"version":"0.43.131","publishedAt":"2026-07-21T10:00:00.000Z","isUrgent":true},{"version":"0.43.130","publishedAt":"2026-07-01T10:00:00.000Z","isUrgent":false}]`
	if got := store.items["update-check-cli-releases"]; got != want {
		t.Fatalf("cached releases = %s", got)
	}
	releases := svc.CLIReleases(context.Background())
	if len(releases) != 2 || releases[0].Version != "0.43.131" || !releases[0].Urgent || releases[1].Urgent {
		t.Fatalf("releases = %+v", releases)
	}
	for _, req := range hub.requests {
		if req.Header.Get("Accept") != "application/vnd.github+json" {
			t.Fatalf("Accept = %q", req.Header.Get("Accept"))
		}
	}
	if hub.requests[1].URL.Query().Get("per_page") != "100" {
		t.Fatalf("cli releases query = %q", hub.requests[1].URL.RawQuery)
	}
}

func TestAvailableUpdateVersion_EmptyUnlessNewer(t *testing.T) {
	for cached, want := range map[string]string{"0.162.10": "", "0.162.9": "", "": "", "garbage": "", "0.162.11": "0.162.11"} {
		svc, store, _ := newService(service.Config{PlatformVersion: "0.162.10"}, nil)
		store.items["update-check-latest-version"] = cached
		if got := svc.AvailableUpdateVersion(context.Background()); got != want {
			t.Errorf("cached %q: available update = %q, want %q", cached, got, want)
		}
	}
}

func TestGates(t *testing.T) {
	cases := map[string]struct {
		cfg           service.Config
		platform, cli bool
	}{
		"self-hosted release":  {service.Config{PlatformVersion: "0.162.10"}, true, true},
		"infisical cloud":      {service.Config{PlatformVersion: "0.162.10", IsInfisicalCloud: true}, false, true},
		"cloud license":        {service.Config{PlatformVersion: "0.162.10", IsCloud: true}, false, true},
		"dedicated hash build": {service.Config{PlatformVersion: "a1b2c3d"}, false, true},
		"no version":           {service.Config{}, false, true},
		"disabled":             {service.Config{PlatformVersion: "0.162.10", Disabled: true}, false, false},
		"offline license":      {service.Config{PlatformVersion: "0.162.10", HasOfflineLicense: true}, false, false},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			svc, store, hub := newService(tc.cfg, map[string]string{latestPath: `{"tag_name":"v9.0.0"}`, cliPath: `[]`})
			svc.Refresh(context.Background())
			var platform, cli bool
			for _, req := range hub.requests {
				platform = platform || req.URL.Path == latestPath
				cli = cli || req.URL.Path == cliPath
			}
			if platform != tc.platform || cli != tc.cli || svc.Enabled() != (tc.platform || tc.cli) {
				t.Fatalf("platform %v, cli %v, enabled %v", platform, cli, svc.Enabled())
			}
			// A disabled check answers nothing even when another pod left a value behind.
			store.items["update-check-latest-version"] = "9.0.0"
			store.items["update-check-cli-releases"] = `[{"version":"1.0.0","publishedAt":"2026-07-21T10:00:00.000Z","isUrgent":false}]`
			if got := svc.AvailableUpdateVersion(context.Background()) != ""; got != tc.platform {
				t.Fatalf("available update present = %v", got)
			}
			if got := len(svc.CLIReleases(context.Background())) == 1; got != tc.cli {
				t.Fatalf("cli releases present = %v", got)
			}
		})
	}
}

func TestRefresh_FailuresLeaveTheCacheUnchanged(t *testing.T) {
	for name, bodies := range map[string]map[string]string{
		"unreachable":       nil,
		"uninterpretable":   {latestPath: `{"tag_name":"nightly"}`, cliPath: `{"message":"rate limited"}`},
		"tag is not a text": {latestPath: `{"tag_name":7}`, cliPath: `[]`},
	} {
		t.Run(name, func(t *testing.T) {
			svc, store, _ := newService(service.Config{PlatformVersion: "0.162.10"}, bodies)
			svc.Refresh(context.Background())
			if len(store.items) != 0 {
				t.Fatalf("cache written: %v", store.items)
			}
		})
	}
}

func TestRefreshMissing_FetchesOnlyWhatIsAbsent(t *testing.T) {
	svc, store, hub := newService(service.Config{PlatformVersion: "0.162.10"}, map[string]string{latestPath: `{"tag_name":"v0.163.0"}`, cliPath: `[]`})
	store.items["update-check-latest-version"] = "0.162.11"
	svc.RefreshMissing(context.Background())
	if len(hub.requests) != 1 || hub.requests[0].URL.Path != cliPath {
		t.Fatalf("requests = %d", len(hub.requests))
	}
	if store.items["update-check-latest-version"] != "0.162.11" {
		t.Fatal("a cached version was overwritten at boot")
	}
}

func TestReads_NeverFailOnKeyStoreErrorsOrBadCache(t *testing.T) {
	svc, store, _ := newService(service.Config{PlatformVersion: "0.162.10"}, nil)
	store.items["update-check-cli-releases"] = `[{"version":"1.0.0","publishedAt":"2026-07-21T10:00:00.000Z"}]`
	if releases := svc.CLIReleases(context.Background()); len(releases) != 0 {
		t.Fatalf("an entry without isUrgent was served: %+v", releases)
	}
	store.items["update-check-cli-releases"] = `not json`
	if releases := svc.CLIReleases(context.Background()); len(releases) != 0 {
		t.Fatalf("releases = %+v", releases)
	}
	store.err = errors.New("redis down")
	store.items["update-check-latest-version"] = "9.0.0"
	if got := svc.AvailableUpdateVersion(context.Background()); got != "" {
		t.Fatalf("available update = %q", got)
	}
	if releases := svc.CLIReleases(context.Background()); len(releases) != 0 {
		t.Fatalf("releases = %+v", releases)
	}
}
