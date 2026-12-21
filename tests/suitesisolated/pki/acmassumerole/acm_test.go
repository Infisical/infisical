package acmassumerole_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/aws"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// customerRole seeds a customer's account holding a role that trusts Infisical's account
// with the organization's ID as the external ID, as the AWS connection guide has customers
// set up, and returns the account's key and the role's ARN.
func customerRole(t *testing.T, tn *harness.Tenant) (*aws.ControlPlane, string, string) {
	t.Helper()
	account := id.Nonce()
	cp := aws.Open(t, fixture.FakenetAdmin(t, tn), account)
	cp.Seed(t, aws.SeedRole(account, "infisical-acm", aws.TrustPolicy(aws.AccountID(instanceKey), tn.OrgID.String())))
	return cp, account, aws.RoleArn(account, "infisical-acm")
}

func createAssumeRoleConnection(t *testing.T, tn *harness.Tenant, roleArn string) uuid.UUID {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"name":        "aws-role-" + id.Short(),
		"method":      "assume-role",
		"credentials": map[string]string{"roleArn": roleArn},
	})
	require.NoError(t, err)
	res, err := tn.Admin.API.CreateAwsAppConnectionWithBodyWithResponse(t.Context(), "application/json", bytes.NewReader(raw))
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "creating the connection: %s", apierr.Body(res.Body))
	var out struct {
		AppConnection struct {
			ID uuid.UUID `json:"id"`
		} `json:"appConnection"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &out))
	return out.AppConnection.ID
}

func TestPkiDiscoveryAwsAcm_AssumeRole(t *testing.T) {
	h := harness.From(t)

	t.Run("should read a region through the assumed role and record it under the role's account", func(t *testing.T) {
		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		cp, account, roleArn := customerRole(t, tn)
		accountID := aws.AccountID(account)
		alb := "arn:aws:elasticloadbalancing:" + aws.Region + ":" + accountID + ":loadbalancer/app/web-" + id.Short() + "/50dc6c495c0c9188"
		cert := aws.ACMCertificate{ARN: aws.ACMCertificateARN(account, aws.Region), DomainName: id.Short() + ".acm.test", InUseBy: []string{alb}}
		cp.Seed(t, aws.SeedACMCertificatesIn(aws.Region, cert))
		connID := createAssumeRoleConnection(t, tn, roleArn)
		discovery := pki.NewACMDiscovery(t, tn.Admin, proj, []string{aws.Region}, connID)

		// Action
		res, err := tn.Admin.API.TriggerPkiDiscoveryScanWithResponse(t.Context(), discovery)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "triggering the scan: %s", apierr.Body(res.Body))
		got := pki.ScanFinished(t, tn.Admin, discovery)

		// Assert
		message := ""
		if got.JSON200.ErrorMessage != nil {
			message = *got.JSON200.ErrorMessage
		}
		require.Equal(t, "completed", got.JSON200.Status, message)
		require.Empty(t, message)
		require.NotNil(t, got.JSON200.ScannedTargets)
		require.Len(t, *got.JSON200.ScannedTargets, 1)
		target := (*got.JSON200.ScannedTargets)[0]
		require.Equal(t, "complete", string(target.Status))
		require.NotNil(t, target.AccountId)
		require.Equal(t, accountID, *target.AccountId)
		rows := pki.ACMInstallations(t, tn.Admin, proj, accountID)
		require.Len(t, rows, 2)
		require.Contains(t, rows, cert.ARN)
		require.Contains(t, rows, alb)
		for _, row := range rows {
			require.Truef(t, strings.HasSuffix(row.Name, " ("+accountID+")"), "installation %q names the role's account", row.Name)
		}
		require.Empty(t, pki.ACMInstallations(t, tn.Admin, proj, aws.AccountID(instanceKey)), "nothing is recorded under Infisical's own account")
	})
}
