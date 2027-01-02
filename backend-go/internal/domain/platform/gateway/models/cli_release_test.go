package models

import (
	"reflect"
	"testing"
	"time"
)

func TestRecommendedCLIVersion(t *testing.T) {
	now := time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC)
	release := func(version string, daysAgo int, urgent ...bool) CLIRelease {
		return CLIRelease{Version: version, PublishedAt: now.AddDate(0, 0, -daysAgo), IsUrgent: len(urgent) > 0 && urgent[0]}
	}
	releases := []CLIRelease{
		release("0.45.21", 1), release("0.45.20", 3), release("0.45.19", 31), release("0.45.18", 40), release("0.44.15", 60),
	}
	sameMinor := releases[:4]
	urgent := []CLIRelease{release("0.45.23", 0), release("0.45.22", 1, true), release("0.45.21", 5)}
	with := func(extra ...CLIRelease) []CLIRelease { return append(extra, releases...) }
	reported := func(version string) *Gateway {
		rec := GatewayRecord{CLIVersionReportedAt: &now}
		if version != "" {
			rec.CLIVersion = &version
		}
		return RestoreGateway(rec)
	}

	cases := []struct {
		name     string
		gateway  *Gateway
		releases []CLIRelease
		want     string
	}{
		{"nothing when the gateway has not reported", RestoreGateway(GatewayRecord{}), releases, ""},
		{"nothing when no releases are known", reported("0.40.0"), nil, ""},
		{"the newest release when the CLI is too old to report its version", reported(""), releases, "0.45.21"},
		{"nothing on the newest release", reported("0.45.21"), releases, ""},
		{"nothing on a newer release", reported("0.46.0"), releases, ""},
		{"nothing on a build from source", reported("devel"), releases, ""},
		{"nothing on a devel snapshot", reported("0.40.0-devel"), releases, ""},
		{"nothing on a commit snapshot", reported("0.40.0-SNAPSHOT-abcdef1"), releases, ""},
		{"a newer minor version as soon as it is out", reported("0.45.21"), with(release("0.46.0", 0)), "0.46.0"},
		{"a newer major version as soon as it is out", reported("0.45.21"), with(release("1.0.0", 0)), "1.0.0"},
		{"nothing 3 days after the first newer patch", reported("0.45.20"), releases, ""},
		{"nothing 3 days after the first newer patch, two behind", reported("0.45.19"), releases, ""},
		{"the newest patch 31 days after the first newer one", reported("0.45.18"), releases, "0.45.21"},
		{"a patch right away when a newer release is urgent", reported("0.45.21"), urgent, "0.45.23"},
		{"nothing when the urgent release is not newer", reported("0.45.22"), urgent, ""},
		{"older than every known release counts from the oldest one", reported("0.45.1"), sameMinor, "0.45.21"},
		{"older than every known release, all of them recent", reported("0.45.1"), sameMinor[:2], ""},
		{"ignores versions that are not a plain release", reported("0.45.21"), with(release("0.46.0-rc1", 0), release("nightly", 0)), ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var want *string
			if tc.want != "" {
				want = &tc.want
			}
			if got := tc.gateway.RecommendedCLIVersion(tc.releases, now); !reflect.DeepEqual(got, want) {
				t.Fatalf("got %v, want %v", deref(got), tc.want)
			}
		})
	}
}

func deref(s *string) string {
	if s == nil {
		return "<nil>"
	}
	return *s
}

func TestOldestAndNewestRelease(t *testing.T) {
	text := func(s *string) string {
		if s == nil {
			return "<nil>"
		}
		return *s
	}
	cases := []struct {
		name           string
		versions       []string
		oldest, newest string
	}{
		{"orders by release number, not text", []string{"0.43.131", "0.45.14-devel", "0.43.9"}, "0.43.9", "0.45.14-devel"},
		{"skips versions that are not a release number", []string{"devel", "1.2", "1..3", "0.43.131"}, "0.43.131", "0.43.131"},
		{"reports nothing when no release was reported", []string{"devel"}, "<nil>", "<nil>"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			oldest, newest := OldestAndNewestRelease(tc.versions)
			if text(oldest) != tc.oldest || text(newest) != tc.newest {
				t.Fatalf("got %s..%s, want %s..%s", text(oldest), text(newest), tc.oldest, tc.newest)
			}
		})
	}
}
