package pki

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// scanTimeout covers the wait for a worker too: a server runs three discovery scans at a
// time, and the throttled one alone holds a worker for over 20 seconds.
const scanTimeout = 60 * time.Second

// ScanFinished waits, reading as `as`, for the discovery's latest scan to complete or fail.
func ScanFinished(tt *testing.T, as *harness.Principal, discoveryID uuid.UUID) *api.GetPkiDiscoveryLatestScanResponse {
	tt.Helper()
	return Poll(tt, "reading the latest scan", func(ctx context.Context) (*api.GetPkiDiscoveryLatestScanResponse, int, []byte, error) {
		res, status, body, err := ReadResponse(ctx, func(ctx context.Context) (*api.GetPkiDiscoveryLatestScanResponse, error) {
			return as.API.GetPkiDiscoveryLatestScanWithResponse(ctx, discoveryID)
		})
		// A 200 with no scan yet is JSON null, so a nil JSON200 alone is not malformed.
		if err == nil && status == http.StatusOK {
			if ct := res.HTTPResponse.Header.Get("Content-Type"); !strings.Contains(ct, "json") {
				err = fmt.Errorf("content type %q", ct)
			}
		}
		return res, status, body, err
	}, func(res *api.GetPkiDiscoveryLatestScanResponse) bool {
		return res.JSON200 != nil && (res.JSON200.Status == "completed" || res.JSON200.Status == "failed")
	}, wait.Timeout(scanTimeout))
}

// NewACMDiscovery creates an AWS Certificate Manager discovery job, as `as`, reading the
// regions through each App Connection.
func NewACMDiscovery(tt *testing.T, as *harness.Principal, proj *Project, regions []string, connIDs ...uuid.UUID) uuid.UUID {
	tt.Helper()
	ids := make([]string, len(connIDs))
	for i, c := range connIDs {
		ids[i] = c.String()
	}
	raw, err := json.Marshal(map[string]any{
		"projectId":     proj.ID.String(),
		"name":          "acm-" + id.Short(),
		"discoveryType": "aws-acm",
		"targetConfig":  map[string]any{"connectionIds": ids, "regions": regions},
	})
	require.NoError(tt, err)
	res, err := as.API.CreatePkiDiscoveryWithBodyWithResponse(tt.Context(), "application/json", bytes.NewReader(raw))
	require.NoError(tt, err)
	require.NotNilf(tt, res.JSON200, "creating an ACM discovery returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Id
}

// ACMInstallation is an installation an AWS Certificate Manager scan recorded.
type ACMInstallation struct {
	ID      uuid.UUID
	Name    string
	Type    string
	Kind    string
	ARN     string
	Service string
	Region  string
}

// ACMInstallations is every installation of the project in the AWS account, by ARN.
func ACMInstallations(tt *testing.T, as *harness.Principal, proj *Project, accountID string) map[string]ACMInstallation {
	tt.Helper()
	out := map[string]ACMInstallation{}
	for offset := 0; ; offset += 100 {
		res, err := as.API.ListPkiInstallationsWithResponse(tt.Context(), &api.ListPkiInstallationsParams{
			ProjectId: new(proj.ID.String()),
			Offset:    new(float32(offset)),
			Limit:     new(float32(100)),
		})
		require.NoError(tt, err)
		require.NotNilf(tt, res.JSON200, "listing installations returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		for _, i := range res.JSON200.Installations {
			details, _ := i.LocationDetails.(map[string]any)
			if i.LocationType != "cloud" || details["accountId"] != accountID {
				continue
			}
			inst := ACMInstallation{ID: i.Id}
			if i.Type != nil {
				inst.Type = *i.Type
			}
			if i.Name != nil {
				inst.Name = *i.Name
			}
			inst.Kind, _ = details["kind"].(string)
			inst.ARN, _ = details["arn"].(string)
			inst.Service, _ = details["awsService"].(string)
			inst.Region, _ = details["region"].(string)
			require.NotContainsf(tt, out, inst.ARN, "two installations for %s", inst.ARN)
			out[inst.ARN] = inst
		}
		if len(res.JSON200.Installations) < 100 {
			return out
		}
	}
}
