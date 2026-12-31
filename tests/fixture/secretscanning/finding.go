// Package secretscanning builds Secret Scanning resources a test needs, and reads the
// findings its scans report.
package secretscanning

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// Finding is one leaked secret, however many places it was found in.
type Finding struct {
	ID            uuid.UUID `json:"id"`
	Status        string    `json:"status"`
	Rule          string    `json:"rule"`
	ResourceName  string    `json:"resourceName"`
	LocationCount int       `json:"locationCount"`
	TriageComment string    `json:"triageComment"`
	Details       struct {
		Commit    string `json:"commit"`
		File      string `json:"file"`
		StartLine int    `json:"startLine"`
	} `json:"details"`
}

// LeakedToken is a new value the scanner's default rules take for a GitHub personal
// access token. The prefix is split so scanners of this repository don't report it.
func LeakedToken() string { return "ghp" + "_" + id.Hex(18) }

// Findings is what actor sees of the findings of one data source.
func Findings(tt *testing.T, actor *harness.Principal, dataSourceID uuid.UUID) []Finding {
	tt.Helper()
	findings, err := listFindings(tt.Context(), actor, dataSourceID)
	require.NoError(tt, err)
	return findings
}

// WaitForFinding polls until a data source has a finding that match accepts. Scans run on
// a queue after the push's webhook is answered.
func WaitForFinding(tt *testing.T, actor *harness.Principal, dataSourceID uuid.UUID, match func(Finding) bool) Finding {
	tt.Helper()
	var last []Finding
	found, err := wait.For(tt.Context(), func(ctx context.Context) (Finding, bool, error) {
		findings, err := listFindings(ctx, actor, dataSourceID)
		if err != nil {
			return Finding{}, false, err
		}
		last = findings
		for _, f := range findings {
			if match(f) {
				return f, true, nil
			}
		}
		return Finding{}, false, nil
	})
	require.NoErrorf(tt, err, "waiting for a finding; the data source has %+v", last)
	return found
}

func listFindings(ctx context.Context, actor *harness.Principal, dataSourceID uuid.UUID) ([]Finding, error) {
	res, err := actor.API.ListSecretScanningFindingsWithResponse(ctx, &api.ListSecretScanningFindingsParams{DataSourceId: &dataSourceID})
	if err != nil {
		return nil, err
	}
	if res.JSON200 == nil {
		return nil, fmt.Errorf("listing findings returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	}
	var out struct {
		Findings []Finding `json:"findings"`
	}
	if err := json.Unmarshal(res.Body, &out); err != nil {
		return nil, err
	}
	return out.Findings, nil
}
