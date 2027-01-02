package models

import (
	"strings"
	"testing"
	"time"
)

func TestNewReport_RendersColumnsInBreakdownOrderAndSigns(t *testing.T) {
	usage := &Usage{
		TotalUsers: 12, AdminUsers: 2,
		UsersByAuthMethod: []Count{{"email", 10}, {"okta-saml", 4}},
		TotalIdentities:   5, IdentitiesByAuthMethod: []Count{{"universal-auth", 3}},
		TotalProjects: 4, ProjectsByType: []Count{{"secret-manager", 3}, {"kms", 1}},
		SecretsPerProject: []int{10, 5, 2},
		TotalSecrets:      17, TotalSecretSyncs: 1, TotalDynamicSecrets: 2, TotalSecretRotations: 3,
	}
	report := NewReport(usage, "license-1", time.Date(2026, 7, 21, 23, 59, 0, 0, time.FixedZone("west", -5*3600)))

	unsigned := "Total Users,Admin Users,Total Identities,Total Projects,Total Secrets,Total Secret Syncs,Total Dynamic Secrets," +
		"Total Secret Rotations,Avg Secrets Per Project,Users Auth email,Users Auth okta-saml,Identities Auth universal-auth," +
		"Projects secret-manager,Projects kms\n12,2,5,4,17,1,2,3,5.67,10,4,3,3,1"
	lines := strings.Split(unsigned, "\n")
	want := lines[0] + ",Signature\n" + lines[1] + "," + report.Signature()
	if report.CSV() != want {
		t.Fatalf("csv =\n%s\nwant\n%s", report.CSV(), want)
	}
	if !Verify(unsigned, report.Signature(), "license-1") {
		t.Fatal("the signature does not verify against the unsigned content")
	}
	if Verify(strings.Replace(unsigned, "12,2", "11,2", 1), report.Signature(), "license-1") || Verify(unsigned, report.Signature(), "license-2") {
		t.Fatal("an edited report or another license verified")
	}
	// The date is the UTC day.
	if report.Filename() != "infisical-usage-report-license-1-2026-07-22.csv" {
		t.Fatalf("filename = %s", report.Filename())
	}
}

// The expected value was computed with Node's crypto module, using the TypeScript construction:
// createHmac("sha256", licenseId).update(createHash("sha256").update(content).digest("hex")).
func TestSign_MatchesTheTypeScriptSignature(t *testing.T) {
	const want = "fd60839296f917a6c2a8f9dd460da34065bfb40d1ae1a254f419003a8f51bdc3"
	if got := Sign("a,b\n1,2", "license-1"); got != want {
		t.Fatalf("signature = %s, want %s", got, want)
	}
}

func TestUsage_AverageSecretsPerProject(t *testing.T) {
	cases := []struct {
		perProject []int
		want       float64
	}{{nil, 0}, {[]int{4}, 4}, {[]int{1, 2}, 1.5}, {[]int{1, 1, 2}, 1.33}, {[]int{2, 2, 1}, 1.67}}
	for _, tc := range cases {
		if got := (&Usage{SecretsPerProject: tc.perProject}).AverageSecretsPerProject(); got != tc.want {
			t.Errorf("average of %v = %v, want %v", tc.perProject, got, tc.want)
		}
	}
}
