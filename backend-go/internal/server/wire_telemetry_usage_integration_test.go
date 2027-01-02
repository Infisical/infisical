//go:build integration

package server

import (
	"testing"

	"github.com/infisical/api/internal/platform/pg/pgtest"
)

func TestTelemetryUsageAdapters_CountPerRootOrg(t *testing.T) {
	db := pgtest.New(t)
	rootOrg := pgtest.NewOrg(t, db)
	var subOrg string
	err := db.Primary().QueryRow(t.Context(),
		`INSERT INTO organizations (name, slug, "rootOrgId", "parentOrgId") VALUES ('sub', $1, $2, $2) RETURNING id::text`,
		"sub-"+rootOrg, rootOrg).Scan(&subOrg)
	if err != nil {
		t.Fatalf("insert sub org: %v", err)
	}
	for _, project := range []struct{ org, projectType string }{{rootOrg, "cert-manager"}, {subOrg, "pam"}} {
		_, err := db.Primary().Exec(t.Context(),
			`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, $3)`,
			project.projectType+"-"+rootOrg, project.org, project.projectType)
		if err != nil {
			t.Fatalf("insert project: %v", err)
		}
	}

	pki, err := telemetryPKIUsage{db: db}.PKIUsageByRootOrg(t.Context())
	if err != nil {
		t.Fatalf("PKIUsageByRootOrg: %v", err)
	}
	listed := false
	for _, org := range pki {
		if org.RootOrgID == rootOrg {
			listed = true
			if org.CAs != 0 || org.ActiveCertificates != 0 {
				t.Errorf("org with an empty cert-manager project = %+v, want zero counts", org)
			}
		}
		if org.RootOrgID == subOrg {
			t.Error("a sub org was reported instead of its root")
		}
	}
	if !listed {
		t.Error("an org with a cert-manager project and no certificates was not listed")
	}

	pam := telemetryPAMUsage{db: db}
	usage, err := pam.PAMUsageByRootOrg(t.Context())
	if err != nil {
		t.Fatalf("PAMUsageByRootOrg: %v", err)
	}
	for _, org := range usage {
		if org.RootOrgID == rootOrg {
			t.Errorf("org without PAM accounts was listed: %+v", org)
		}
	}
	if users, identities, err := pam.CountPAMMembers(t.Context(), rootOrg); err != nil || users != 0 || identities != 0 {
		t.Errorf("CountPAMMembers = %d users, %d identities, %v; want 0, 0, nil", users, identities, err)
	}

	gateways, err := telemetryGatewayUsage{db: db}.GatewayUsageByRootOrg(t.Context())
	if err != nil {
		t.Fatalf("GatewayUsageByRootOrg: %v", err)
	}
	for _, org := range gateways {
		if org.RootOrgID == rootOrg {
			t.Errorf("org without gateways was listed: %+v", org)
		}
	}
}
