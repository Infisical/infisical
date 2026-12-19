package discovery_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/aws"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// acmAccount is an AWS App Connection and the fake account it reads.
type acmAccount struct {
	ConnID    uuid.UUID
	Name      string
	AccountID string
	cp        *aws.ControlPlane
	// key is the access key that names the account in the fake.
	key string
}

func newACMAccount(t *testing.T, tn *harness.Tenant) *acmAccount {
	t.Helper()
	conn := fixture.NewAppConnection(t, tn, fixture.AWSAccessKeyAppConnection)
	return &acmAccount{
		ConnID:    conn.ID,
		Name:      conn.Name,
		AccountID: aws.AccountID(conn.Nonce()),
		cp:        aws.Open(t, conn.FakenetAdmin(t), conn.Nonce()),
		key:       conn.Nonce(),
	}
}

// secondConnection is another AWS App Connection, on its own access key, to the same
// account.
func (a *acmAccount) secondConnection(t *testing.T, tn *harness.Tenant) *acmAccount {
	t.Helper()
	keyID := "AKIA" + id.Short() + id.Short()
	a.cp.Seed(t, aws.SeedAccountKey(a.key, keyID))
	name := "aws-" + id.Short()
	raw, err := fixture.AWSAccessKeyAppConnectionBody(name, keyID, aws.SecretAccessKey(keyID))
	require.NoError(t, err)
	res, err := tn.Admin.API.CreateAwsAppConnectionWithBodyWithResponse(t.Context(), "application/json", bytes.NewReader(raw))
	require.NoError(t, err)
	var out struct {
		AppConnection struct {
			ID uuid.UUID `json:"id"`
		} `json:"appConnection"`
	}
	require.Equalf(t, http.StatusOK, res.StatusCode(), "creating the second connection: %s", apierr.Body(res.Body))
	require.NoError(t, json.Unmarshal(res.Body, &out))
	return &acmAccount{ConnID: out.AppConnection.ID, Name: name, AccountID: a.AccountID, cp: a.cp, key: a.key}
}

// seed puts certificates in the account's ACM in region and returns their ARNs in order.
func (a *acmAccount) seed(t *testing.T, region string, certs ...aws.ACMCertificate) []string {
	t.Helper()
	for i := range certs {
		if certs[i].ARN == "" {
			certs[i].ARN = aws.ACMCertificateARN(a.key, region)
		}
	}
	a.cp.Seed(t, aws.SeedACMCertificatesIn(region, certs...))
	arns := make([]string, len(certs))
	for i, c := range certs {
		arns[i] = c.ARN
	}
	return arns
}

// loadBalancerARN is an ALB ARN in the account and region.
func (a *acmAccount) loadBalancerARN(region string) string {
	return "arn:aws:elasticloadbalancing:" + region + ":" + a.AccountID + ":loadbalancer/app/web-" + id.Short() + "/50dc6c495c0c9188"
}

// createACMJob sends a create request with the body as given, so a test can send what
// the generated types cannot express.
func createACMJob(t *testing.T, as *harness.Principal, proj *pki.Project, extra map[string]any) *api.CreatePkiDiscoveryResponse {
	t.Helper()
	body := map[string]any{
		"projectId":     proj.ID.String(),
		"name":          "acm-" + id.Short(),
		"discoveryType": "aws-acm",
	}
	for k, v := range extra {
		body[k] = v
	}
	raw, err := json.Marshal(body)
	require.NoError(t, err)
	res, err := as.API.CreatePkiDiscoveryWithBodyWithResponse(t.Context(), "application/json", bytes.NewReader(raw))
	require.NoError(t, err)
	return res
}

func acmTarget(regions []string, conns ...*acmAccount) map[string]any {
	ids := make([]string, len(conns))
	for i, c := range conns {
		ids[i] = c.ConnID.String()
	}
	return map[string]any{"targetConfig": map[string]any{"connectionIds": ids, "regions": regions}}
}

func newACMDiscovery(t *testing.T, tn *harness.Tenant, proj *pki.Project, regions []string, conns ...*acmAccount) uuid.UUID {
	t.Helper()
	res := createACMJob(t, tn.Admin, proj, acmTarget(regions, conns...))
	require.NotNilf(t, res.JSON200, "creating an ACM discovery returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Id
}

// discoveryCount is how many discovery jobs the project holds.
func discoveryCount(t *testing.T, tn *harness.Tenant, proj *pki.Project) int {
	t.Helper()
	res, err := tn.Admin.API.ListPkiDiscoveriesWithResponse(t.Context(), &api.ListPkiDiscoveriesParams{ProjectId: new(proj.ID.String())})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing discoveries returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return int(res.JSON200.TotalCount)
}

type acmInstallation struct {
	ID      uuid.UUID
	Type    string
	Kind    string
	ARN     string
	Service string
	Region  string
}

// acmInstallations is every installation of the project in the AWS account, by ARN.
func acmInstallations(t *testing.T, tn *harness.Tenant, proj *pki.Project, accountID string) map[string]acmInstallation {
	t.Helper()
	out := map[string]acmInstallation{}
	for offset := 0; ; offset += 100 {
		res, err := tn.Admin.API.ListPkiInstallationsWithResponse(t.Context(), &api.ListPkiInstallationsParams{
			ProjectId: new(proj.ID.String()),
			Offset:    new(float32(offset)),
			Limit:     new(float32(100)),
		})
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "listing installations returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		for _, i := range res.JSON200.Installations {
			details, _ := i.LocationDetails.(map[string]any)
			if i.LocationType != "cloud" || details["accountId"] != accountID {
				continue
			}
			inst := acmInstallation{ID: i.Id}
			if i.Type != nil {
				inst.Type = *i.Type
			}
			inst.Kind, _ = details["kind"].(string)
			inst.ARN, _ = details["arn"].(string)
			inst.Service, _ = details["awsService"].(string)
			inst.Region, _ = details["region"].(string)
			require.NotContainsf(t, out, inst.ARN, "two installations for %s", inst.ARN)
			out[inst.ARN] = inst
		}
		if len(res.JSON200.Installations) < 100 {
			return out
		}
	}
}

// certificateExists reports whether the certificate can still be read from the inventory.
func certificateExists(t *testing.T, tn *harness.Tenant, certID uuid.UUID) bool {
	t.Helper()
	res, err := tn.Admin.API.GetCertificateWithResponse(t.Context(), certID, nil)
	require.NoError(t, err)
	return res.StatusCode() == http.StatusOK
}

func scanMessage(got *api.GetPkiDiscoveryLatestScanResponse) string {
	if got.JSON200.ErrorMessage == nil {
		return ""
	}
	return *got.JSON200.ErrorMessage
}

func count(v *float32) int {
	if v == nil {
		return -1
	}
	return int(*v)
}
