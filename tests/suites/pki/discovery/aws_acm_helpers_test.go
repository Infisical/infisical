package discovery_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"slices"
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

// updateACMJob sends an update request with the body as given.
func updateACMJob(t *testing.T, as *harness.Principal, discovery uuid.UUID, body map[string]any) *api.UpdatePkiDiscoveryResponse {
	t.Helper()
	raw, err := json.Marshal(body)
	require.NoError(t, err)
	res, err := as.API.UpdatePkiDiscoveryWithBodyWithResponse(t.Context(), discovery, "application/json", bytes.NewReader(raw))
	require.NoError(t, err)
	return res
}

// jobRegions is the regions the job holds as saved.
func jobRegions(t *testing.T, tn *harness.Tenant, discovery uuid.UUID) []string {
	t.Helper()
	res, err := tn.Admin.API.GetPkiDiscoveryWithResponse(t.Context(), discovery)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "reading the discovery: %s", apierr.Body(res.Body))
	var got struct {
		TargetConfig struct {
			Regions []string `json:"regions"`
		} `json:"targetConfig"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &got))
	return got.TargetConfig.Regions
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
	ids := make([]uuid.UUID, len(conns))
	for i, c := range conns {
		ids[i] = c.ConnID
	}
	return pki.NewACMDiscovery(t, tn.Admin, proj, regions, ids...)
}

// rescan reads the account's home region again with a new job, since a job's manual
// scans are one a day; ACM rows belong to the project, keyed by account, region and ARN,
// so every job that reads the region sees the same rows.
func rescan(t *testing.T, tn *harness.Tenant, proj *pki.Project, acct *acmAccount) *api.GetPkiDiscoveryLatestScanResponse {
	t.Helper()
	return scanned(t, tn, newACMDiscovery(t, tn, proj, []string{aws.Region}, acct))
}

// listedInstallation is what the installation list says about one AWS installation.
type listedInstallation struct {
	Name              string   `json:"name"`
	PrimaryCertName   string   `json:"primaryCertName"`
	CertificateNames  []string `json:"certificateNames"`
	CertificatesCount int      `json:"certificatesCount"`
	LocationDetails   struct {
		ARN string `json:"arn"`
		// InUse is nil when the row does not say.
		InUse *bool `json:"inUse"`
	} `json:"locationDetails"`
}

// listedInstallations is the first page of the project's installation list, by ARN.
func listedInstallations(t *testing.T, tn *harness.Tenant, proj *pki.Project) map[string]listedInstallation {
	t.Helper()
	res, err := tn.Admin.API.ListPkiInstallationsWithResponse(t.Context(), &api.ListPkiInstallationsParams{ProjectId: new(proj.ID.String())})
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "listing installations: %s", apierr.Body(res.Body))
	var got struct {
		Installations []listedInstallation `json:"installations"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &got))
	out := make(map[string]listedInstallation, len(got.Installations))
	for _, i := range got.Installations {
		out[i.LocationDetails.ARN] = i
	}
	return out
}

// discoveryCount is how many discovery jobs the project holds.
func discoveryCount(t *testing.T, tn *harness.Tenant, proj *pki.Project) int {
	t.Helper()
	res, err := tn.Admin.API.ListPkiDiscoveriesWithResponse(t.Context(), &api.ListPkiDiscoveriesParams{ProjectId: new(proj.ID.String())})
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "listing discoveries returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return int(res.JSON200.TotalCount)
}

// targetStatus is how completely the scan read one region of one connection: complete,
// partial, failed, or ignored when the job changed before its results were saved.
func targetStatus(t *testing.T, got *api.GetPkiDiscoveryLatestScanResponse, connectionName, region string) string {
	t.Helper()
	require.NotNil(t, got.JSON200.ScannedTargets)
	for _, target := range *got.JSON200.ScannedTargets {
		if target.ConnectionName == connectionName && target.Region == region {
			return string(target.Status)
		}
	}
	require.Failf(t, "no scanned target", "%s in %s", connectionName, region)
	return ""
}

// seedDomains seeds n certificates in region and returns their ARNs, sorted as ACM
// lists them.
func (a *acmAccount) seedDomains(t *testing.T, region string, n int) []string {
	t.Helper()
	certs := make([]aws.ACMCertificate, n)
	for i := range certs {
		certs[i] = aws.ACMCertificate{DomainName: targetName()}
	}
	arns := a.seed(t, region, certs...)
	slices.Sort(arns)
	return arns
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
