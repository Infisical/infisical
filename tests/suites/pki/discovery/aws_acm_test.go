package discovery_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/fakes/aws"
	"github.com/Infisical/infisical/tests/fakes/license"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const (
	acmRegionNotEnabled = "AWS rejected the connection's credentials in this region, so the region is likely not enabled for this account. Enable it in the account's AWS settings, or remove it from the job."
	acmGrant            = "Grant acm:ListCertificates, acm:DescribeCertificate and acm:GetCertificate to the connection's IAM role or user."
)

func TestPkiDiscoveryAwsAcm_Create(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a malformed target and store nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		conn := acct.ConnID.String()
		tooMany := make([]string, 101)
		for i := range tooMany {
			tooMany[i] = uuid.NewString()
		}
		cases := []struct {
			name    string
			target  map[string]any
			status  int
			refusal string
		}{
			{"no connections", map[string]any{"connectionIds": []string{}, "regions": []string{"us-east-1"}},
				http.StatusUnprocessableEntity, "targetConfig.connectionIds: Select at least one connection"},
			{"101 connections", map[string]any{"connectionIds": tooMany, "regions": []string{"us-east-1"}},
				http.StatusBadRequest, "targetConfig.connectionIds: Select at most 100 AWS connections"},
			{"a duplicate connection", map[string]any{"connectionIds": []string{conn, conn}, "regions": []string{"us-east-1"}},
				http.StatusBadRequest, "targetConfig.connectionIds: Each AWS connection can be listed once"},
			{"an extra key", map[string]any{"connectionIds": []string{conn}, "regions": []string{"us-east-1"}, "namespaces": []string{"default"}},
				http.StatusBadRequest, "targetConfig: Unrecognized key(s) in object: 'namespaces'"},
			{"no regions", map[string]any{"connectionIds": []string{conn}, "regions": []string{}},
				http.StatusBadRequest, "targetConfig.regions: Select at least one region"},
			{"a duplicate region", map[string]any{"connectionIds": []string{conn}, "regions": []string{"us-east-1", "us-east-1"}},
				http.StatusBadRequest, "targetConfig.regions: Each region can be listed once"},
			{"an unknown region", map[string]any{"connectionIds": []string{conn}, "regions": []string{"mars-north-1"}},
				http.StatusBadRequest, "targetConfig.regions: Infisical can't scan these regions: mars-north-1"},
		}

		for _, c := range cases {
			// Action
			res := createACMJob(t, tn.Admin, proj, map[string]any{"targetConfig": c.target})

			// Assert
			require.Equalf(t, c.status, res.StatusCode(), "%s: %s", c.name, apierr.Body(res.Body))
			require.Truef(t, strings.HasPrefix(refusal(t, res.Body), c.refusal), "%s: got %q", c.name, refusal(t, res.Body))
		}
		require.Zero(t, discoveryCount(t, tn, proj))
	})

	t.Run("should refuse a gateway or gateway pool on the job because ACM discovery calls AWS directly", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)

		for _, field := range []string{"gatewayId", "gatewayPoolId"} {
			body := acmTarget([]string{aws.Region}, acct)
			body[field] = uuid.NewString()

			// Action
			res := createACMJob(t, tn.Admin, proj, body)

			// Assert
			require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "%s: %s", field, apierr.Body(res.Body))
			require.Equal(t, "AWS Certificate Manager discovery calls AWS directly, so a gateway or gateway pool cannot be set on the job", apierr.Message(res.Body))
		}
		require.Zero(t, discoveryCount(t, tn, proj))
	})

	t.Run("should save a job on a connection with no gateway without calling AWS, even when its credentials no longer work", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		regions := []string{"us-east-1", "eu-west-1"}
		acct.cp.Seed(t, aws.Deny(aws.STS, "GetCallerIdentity"), aws.Deny(aws.STSIn("eu-west-1"), "GetCallerIdentity"))
		before := awsCallCount(t, acct, regions)

		// Action
		res := createACMJob(t, tn.Admin, proj, acmTarget(regions, acct))

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "creating the job: %s", apierr.Body(res.Body))
		require.Equal(t, before, awsCallCount(t, acct, regions))
		require.Equal(t, 1, discoveryCount(t, tn, proj))
	})

	t.Run("should refuse a connection that is not an AWS connection", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		github := fixture.NewAppConnection(t, tn, fixture.GitHubPATAppConnection)

		// Action
		res := createACMJob(t, tn.Admin, proj, map[string]any{"targetConfig": map[string]any{
			"connectionIds": []string{github.ID.String()}, "regions": []string{aws.Region},
		}})

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "GitHub Connection with ID "+github.ID.String()+" cannot be used to connect to AWS", apierr.Message(res.Body))
		require.Zero(t, discoveryCount(t, tn, proj))
	})

	t.Run("should refuse another organization's AWS connection as not found", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		other := newACMAccount(t, h.NewTenant(t))

		// Action
		res := createACMJob(t, tn.Admin, proj, acmTarget([]string{aws.Region}, other))

		// Assert
		require.Equalf(t, http.StatusNotFound, res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "Could not find App Connection with ID "+other.ConnID.String(), apierr.Message(res.Body))
		require.Zero(t, discoveryCount(t, tn, proj))
	})

	t.Run("should refuse a project admin who may not connect to the AWS connection", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		admin := tn.NewUser(t, harness.OrgRole("no-access"))
		fixture.ExistingProject(tn, proj.ID.String()).Grant(t, admin, "admin")

		// Action
		res := createACMJob(t, admin, proj, acmTarget([]string{aws.Region}, acct))

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), apierr.Body(res.Body))
		require.Zero(t, discoveryCount(t, tn, proj))
	})

	t.Run("should refuse a job when the plan does not include certificate discovery", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t, harness.WithPlan(license.Enterprise().Without(license.PKIDiscovery)))
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)

		// Action
		res := createACMJob(t, tn.Admin, proj, acmTarget([]string{aws.Region}, acct))

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "Failed to create certificate discovery due to plan restriction. Upgrade plan to use certificate discovery.", apierr.Message(res.Body))
		require.Zero(t, discoveryCount(t, tn, proj))
	})

	t.Run("should refuse a job past the organization's discovery job cap", func(t *testing.T) {
		t.Parallel()

		// Setup
		jobCap := license.Feature{V2: "pki_discovery_jobs_per_org_limit"}
		tn := h.NewTenant(t, harness.WithPlan(license.Enterprise().With(jobCap, 1)))
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		newACMDiscovery(t, tn, proj, []string{aws.Region}, acct)

		// Action
		res := createACMJob(t, tn.Admin, proj, acmTarget([]string{aws.Region}, acct))

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "Your organization already has the maximum of 1 certificate discovery jobs. Delete discovery jobs you no longer use before creating another.", apierr.Message(res.Body))
		require.Equal(t, 1, discoveryCount(t, tn, proj))
	})
}

// awsCallCount is how many requests the account's ACM and STS hosts in the regions
// received.
func awsCallCount(t *testing.T, acct *acmAccount, regions []string) int {
	t.Helper()
	n := 0
	for _, region := range regions {
		n += len(acct.cp.ACMRegion(t, region).Calls(t)) + len(acct.cp.STSRegion(t, region).Calls(t))
	}
	return n
}

func TestPkiDiscoveryAwsAcm_Update(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	adminWithoutConnect := func(t *testing.T, tn *harness.Tenant, proj *pki.Project) *harness.Principal {
		t.Helper()
		admin := tn.NewUser(t, harness.OrgRole("no-access"))
		fixture.ExistingProject(tn, proj.ID.String()).Grant(t, admin, "admin")
		return admin
	}

	t.Run("should refuse a project admin who may not connect to the AWS connection when they add a region", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Adding a region reads certificates the job could not read before, so it needs
			Connect on every connection already on the job, as creating the job does.`)

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region}, acct)
		admin := adminWithoutConnect(t, tn, proj)

		// Action
		res := updateACMJob(t, admin, discovery, acmTarget([]string{aws.Region, "eu-west-1"}, acct))

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, "PermissionDenied", apierr.Public(t, res.Body)["error"])
		require.Equal(t, []string{aws.Region}, jobRegions(t, tn, discovery))
	})

	t.Run("should let a project admin who may not connect to the AWS connection remove a region", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Removing a region reads nothing new, so it needs no Connect.`)

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region, "eu-west-1"}, acct)
		admin := adminWithoutConnect(t, tn, proj)

		// Action
		res := updateACMJob(t, admin, discovery, acmTarget([]string{aws.Region}, acct))

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, []string{aws.Region}, jobRegions(t, tn, discovery))
	})
}

func TestPkiDiscoveryAwsAcm_Scan(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should import EC, RSA 3072 and RSA 4096 certificates and count one region per connection and region", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		arns := acct.seed(t, "eu-west-1",
			aws.ACMCertificate{DomainName: "ec-" + targetName(), KeyAlgorithm: "EC_prime256v1"},
			aws.ACMCertificate{DomainName: "rsa3-" + targetName(), KeyAlgorithm: "RSA_3072"},
			aws.ACMCertificate{DomainName: "rsa4-" + targetName(), KeyAlgorithm: "RSA_4096"},
		)
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region, "eu-west-1"}, acct)

		// Action
		got := scanned(t, tn, discovery)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Empty(t, scanMessage(got))
		require.Equal(t, 2, int(got.JSON200.TargetsScannedCount), "Regions scanned is connections x regions")
		require.Equal(t, 3, count(got.JSON200.CertificatesFoundCount))
		rows := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		require.Len(t, rows, 3)
		for _, arn := range arns {
			require.Equal(t, "aws-acm-certificate", rows[arn].Kind)
			require.Equal(t, "eu-west-1", rows[arn].Region)
			require.Len(t, certificatesAt(t, tn, rows[arn].ID), 1)
		}
	})

	t.Run("should record an ALB serving three certificates as one load balancer linked to all three", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		alb := acct.loadBalancerARN(aws.Region)
		arns := acct.seed(t, aws.Region,
			aws.ACMCertificate{DomainName: "a-" + targetName(), InUseBy: []string{alb}},
			aws.ACMCertificate{DomainName: "b-" + targetName(), InUseBy: []string{alb}},
			aws.ACMCertificate{DomainName: "c-" + targetName(), InUseBy: []string{alb}},
		)
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region}, acct)

		// Action
		got := scanned(t, tn, discovery)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		rows := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		require.Len(t, rows, 4)
		require.Equal(t, "load_balancer", rows[alb].Type)
		require.Equal(t, "elasticloadbalancing", rows[alb].Service)
		var served []uuid.UUID
		for _, c := range certificatesAt(t, tn, rows[alb].ID) {
			served = append(served, c.ID)
		}
		var stored []uuid.UUID
		for _, arn := range arns {
			certs := certificatesAt(t, tn, rows[arn].ID)
			require.Len(t, certs, 1)
			stored = append(stored, certs[0].ID)
		}
		require.ElementsMatch(t, stored, served)
	})

	t.Run("should name every certificate a load balancer serves, including two that share a name", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		alb := acct.loadBalancerARN(aws.Region)
		shared, other := "a-"+targetName(), "b-"+targetName()
		arns := acct.seed(t, aws.Region,
			aws.ACMCertificate{DomainName: shared, InUseBy: []string{alb}},
			aws.ACMCertificate{DomainName: shared, InUseBy: []string{alb}},
			aws.ACMCertificate{DomainName: other, InUseBy: []string{alb}},
		)

		// Action
		got := rescan(t, tn, proj, acct)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		rows := listedInstallations(t, tn, proj)
		require.ElementsMatch(t, []string{shared, shared, other}, rows[alb].CertificateNames)
		require.Equal(t, 3, rows[alb].CertificatesCount)
		require.Equal(t, rows[alb].CertificateNames[0], rows[alb].PrimaryCertName)
		require.Equal(t, []string{other}, rows[arns[2]].CertificateNames)
	})

	t.Run("should say whether an AWS resource uses a certificate, on the certificate's own installation only", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		alb := acct.loadBalancerARN(aws.Region)
		arns := acct.seed(t, aws.Region,
			aws.ACMCertificate{DomainName: targetName(), InUseBy: []string{alb}},
			aws.ACMCertificate{DomainName: targetName()},
		)

		// Action
		got := rescan(t, tn, proj, acct)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		rows := listedInstallations(t, tn, proj)
		require.Len(t, rows, 3)
		require.Equal(t, new(true), rows[arns[0]].LocationDetails.InUse)
		require.Equal(t, new(false), rows[arns[1]].LocationDetails.InUse)
		require.Nil(t, rows[alb].LocationDetails.InUse)
	})

	t.Run("should name a certificate by its domain and a load balancer by its AWS name", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		domain := targetName()
		alb := "arn:aws:elasticloadbalancing:us-east-1:" + acct.AccountID + ":loadbalancer/app/api-alb/50dc6c495c0c9188"
		acct.seed(t, "us-east-1", aws.ACMCertificate{
			ARN:        "arn:aws:acm:us-east-1:" + acct.AccountID + ":certificate/7c1e3a5f-1234-4234-8234-123456789012",
			DomainName: domain,
			InUseBy:    []string{alb},
		})

		// Action
		got := rescan(t, tn, proj, acct)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		var names []string
		for _, row := range listedInstallations(t, tn, proj) {
			names = append(names, row.Name)
		}
		require.ElementsMatch(t, []string{
			"us-east-1:acm/" + domain + " (7c1e3a5f)",
			"us-east-1:app/api-alb (" + acct.AccountID + ")",
		}, names)
	})

	t.Run("should read and write each region once when two connections reach one account", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `One read of a region holding one certificate is four ACM requests: the plain listing,
the Amazon N2 listing, and DescribeCertificate and GetCertificate for the certificate. Both
connections' keys reach the same account, so a second read of the region would show as eight.`)

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		first := newACMAccount(t, tn)
		second := first.secondConnection(t, tn)
		alb := first.loadBalancerARN(aws.Region)
		arns := first.seed(t, aws.Region, aws.ACMCertificate{DomainName: targetName(), InUseBy: []string{alb}})
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region}, first, second)

		// Action
		got := scanned(t, tn, discovery)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Equal(t, 2, int(got.JSON200.TargetsScannedCount))
		require.Equal(t, 0, int(got.JSON200.TargetsFailedCount))
		require.Equal(t, 1, count(got.JSON200.CertificatesFoundCount))
		require.Len(t, first.cp.ACM.Calls(t), 4, "the region is read once for both connections")
		require.NotNil(t, got.JSON200.ScannedTargets)
		targets := *got.JSON200.ScannedTargets
		require.Len(t, targets, 2)
		readBy := map[string]string{}
		for _, target := range targets {
			require.Equal(t, "complete", string(target.Status))
			if target.ReadBy != nil {
				readBy[target.ConnectionName] = *target.ReadBy
			}
		}
		require.Len(t, readBy, 1, "only the connection that didn't read the region names the one that did")
		require.Contains(t, []map[string]string{{first.Name: second.Name}, {second.Name: first.Name}}, readBy)
		rows := pki.ACMInstallations(t, tn.Admin, proj, first.AccountID)
		require.Len(t, rows, 2)
		require.Contains(t, rows, arns[0])
		require.Contains(t, rows, alb)
	})

	t.Run("should read every page when a region holds 150 certificates", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Infisical asks ACM for 1000 certificates a page, and ACM may return fewer. The fake
			returns at most 100 a page here, so 150 needs a second page.`)

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		certs := make([]aws.ACMCertificate, 150)
		for i := range certs {
			certs[i] = aws.ACMCertificate{DomainName: targetName()}
		}
		acct.seed(t, aws.Region, certs...)
		acct.cp.Seed(t, aws.CapACMListPage(aws.Region, 100))
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region}, acct)

		// Action
		got := scanned(t, tn, discovery)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Empty(t, scanMessage(got))
		require.Equal(t, 150, count(got.JSON200.CertificatesFoundCount))
		require.Equal(t, 150, count(got.JSON200.InstallationsFoundCount))
		require.GreaterOrEqual(t, acct.cp.ACM.Received(t, http.MethodPost, "/"), 2*150+3, "both pages listed, every certificate described and downloaded")
	})

	t.Run("should skip only a region that is not enabled for the account and complete", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		arns := acct.seed(t, aws.Region, aws.ACMCertificate{DomainName: targetName()})
		acct.cp.Seed(t, aws.RegionNotEnabled("ap-southeast-2")...)
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region, "ap-southeast-2"}, acct)

		// Action
		got := scanned(t, tn, discovery)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Equal(t, "AWS Certificate Manager in ap-southeast-2 ("+acct.Name+"): "+acmRegionNotEnabled, scanMessage(got))
		require.Equal(t, 2, int(got.JSON200.TargetsScannedCount))
		require.Equal(t, 1, int(got.JSON200.TargetsFailedCount))
		require.Contains(t, pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID), arns[0])
	})

	t.Run("should fail a region whose connections drop as unreachable without holding up the scan", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		arns := acct.seed(t, aws.Region, aws.ACMCertificate{DomainName: targetName()})
		acct.cp.ACMRegion(t, "us-west-2").Fail(t, http.MethodPost, "/", 0, fakenet.Hangup())
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region, "us-west-2"}, acct)

		// Action
		got := scanned(t, tn, discovery)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Equal(t, "AWS Certificate Manager in us-west-2 ("+acct.Name+"): Infisical could not reach AWS Certificate Manager in this region (ECONNRESET). The next scan reads this region again.", scanMessage(got))
		require.Contains(t, pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID), arns[0])
	})

	t.Run("should name the ACM actions to grant, and no ARN, when listing is denied in a region", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		arns := acct.seed(t, aws.Region, aws.ACMCertificate{DomainName: targetName()})
		acct.cp.Seed(t, aws.Deny(aws.ACMIn("eu-central-1"), "ListCertificates"))
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region, "eu-central-1"}, acct)

		// Action
		got := scanned(t, tn, discovery)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Equal(t, "AWS Certificate Manager in eu-central-1 ("+acct.Name+"): The connection is not allowed to call acm:ListCertificates in this region (AccessDeniedException). "+acmGrant, scanMessage(got))
		require.NotContains(t, scanMessage(got), "arn:")
		require.Contains(t, pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID), arns[0])
	})

	t.Run("should fail every region of a connection with one reason when STS rejects the session that looks up its account", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `GetCallerIdentity needs no permission and an explicit Deny does not block it, so
			AWS refuses it only when the session itself is rejected. The fake's Deny stands in for
			that, and the message points at the credentials or role rather than a permission.`)

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		acct.seed(t, aws.Region, aws.ACMCertificate{DomainName: targetName()})
		acct.cp.Seed(t, aws.Deny(aws.STS, "GetCallerIdentity"))
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region, "us-east-2"}, acct)

		// Action
		got := scanned(t, tn, discovery)

		// Assert
		require.Equal(t, "failed", got.JSON200.Status)
		require.Equal(t, acct.Name+": AWS STS rejected the AWS connection's session when Infisical looked up its account (AccessDenied). Check the connection's credentials or role. The next scan reads the connection's regions again.", scanMessage(got))
		require.Equal(t, 2, int(got.JSON200.TargetsScannedCount))
		require.Equal(t, 2, int(got.JSON200.TargetsFailedCount))
		require.Zero(t, acct.cp.ACM.Received(t, http.MethodPost, "/"), "no region is read without the account")
		require.Empty(t, pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID))
	})

	t.Run("should fail the scan when every region of every connection failed", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		first, second := newACMAccount(t, tn), newACMAccount(t, tn)
		regions := []string{aws.Region, "us-east-2"}
		for _, acct := range []*acmAccount{first, second} {
			acct.cp.Seed(t, aws.Deny(aws.ACM, "ListCertificates"), aws.Deny(aws.ACMIn("us-east-2"), "ListCertificates"))
		}
		discovery := newACMDiscovery(t, tn, proj, regions, first, second)

		// Action
		got := scanned(t, tn, discovery)

		// Assert
		require.Equal(t, "failed", got.JSON200.Status)
		require.Equal(t, first.Name+", "+second.Name+": AWS Certificate Manager could not be read in any region. The connection is not allowed to call acm:ListCertificates in this region (AccessDeniedException). "+acmGrant, scanMessage(got))
		require.Equal(t, 4, int(got.JSON200.TargetsScannedCount))
		require.Equal(t, 4, int(got.JSON200.TargetsFailedCount))
	})
}

func TestPkiDiscoveryAwsAcm_Revocation(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	// keyCompromise is the CRL reason code for KEY_COMPROMISE (RFC 5280, section 5.3.1).
	const keyCompromise = 1

	t.Run("should import a certificate revoked in ACM as revoked, with AWS's date and reason", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		revokedAt := time.Now().UTC().AddDate(0, 0, -3).Truncate(time.Second)
		arns := acct.seed(t, aws.Region, aws.ACMCertificate{
			DomainName: targetName(), Status: "REVOKED", RevokedAt: &revokedAt, RevocationReason: "KEY_COMPROMISE",
			NotBefore: revokedAt.AddDate(0, 0, -7),
		})

		// Action
		got := rescan(t, tn, proj, acct)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Empty(t, scanMessage(got))
		require.Equal(t, 1, count(got.JSON200.CertificatesFoundCount))
		rows := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		require.Contains(t, rows, arns[0])
		linked := certificatesAt(t, tn, rows[arns[0]].ID)
		require.Len(t, linked, 1)
		requireRevoked(t, tn, linked[0].ID, revokedAt, keyCompromise)
	})

	for name, withheld := range map[string]bool{
		"should mark a certificate revoked, audit it, and keep its installation when ACM revokes it between two scans": false,
		"should mark a certificate revoked when ACM revokes it and no longer returns its body":                         true,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			proj := pki.CertManager(t, tn)
			acct := newACMAccount(t, tn)
			arns := acct.seed(t, aws.Region, aws.ACMCertificate{DomainName: targetName()})
			rescan(t, tn, proj, acct)
			installation := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)[arns[0]].ID
			linked := certificatesAt(t, tn, installation)
			require.Len(t, linked, 1)
			require.Equal(t, "active", pki.ReadCertificate(t, tn.Admin, linked[0].ID).JSON200.Certificate.Status)
			revokedAt := time.Now().UTC().Truncate(time.Second)
			acct.cp.Seed(t, aws.SeedACMCertificatesIn(aws.Region, aws.ACMCertificate{
				ARN: arns[0], Certificate: acct.cp.CertificatesIn(t, aws.Region)[arns[0]].Certificate,
				Status: "REVOKED", RevokedAt: &revokedAt, RevocationReason: "KEY_COMPROMISE", WithholdBody: withheld,
			}))

			// Action
			got := rescan(t, tn, proj, acct)

			// Assert
			require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
			require.Empty(t, scanMessage(got))
			requireRevoked(t, tn, linked[0].ID, revokedAt, keyCompromise)
			require.Equal(t, 0, count(got.JSON200.InstallationsRemovedCount))
			require.Equal(t, installation, pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)[arns[0]].ID)
			require.Equal(t, linked, certificatesAt(t, tn, installation))
			events := fixture.WaitForAuditEvents(t, tn, "revoke-cert", 1, func(e fixture.AuditEvent) bool {
				return e.Metadata["certId"] == linked[0].ID.String()
			})
			require.Len(t, events, 1)
			require.Equal(t, "platform", events[0].ActorType)
		})
	}

	t.Run("should mark and link a certificate when ACM withholds the revoked entry and another region still returns it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		held := acct.seed(t, "eu-west-1", aws.ACMCertificate{DomainName: targetName()})
		revokedAt := time.Now().UTC().AddDate(0, 0, -3).Truncate(time.Second)
		alb := acct.loadBalancerARN(aws.Region)
		withheld := acct.seed(t, aws.Region, aws.ACMCertificate{
			Certificate: acct.cp.CertificatesIn(t, "eu-west-1")[held[0]].Certificate,
			Status:      "REVOKED", RevokedAt: &revokedAt, RevocationReason: "KEY_COMPROMISE", WithholdBody: true,
			InUseBy: []string{alb},
		})

		// Action
		got := scanned(t, tn, newACMDiscovery(t, tn, proj, []string{aws.Region, "eu-west-1"}, acct))

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Empty(t, scanMessage(got))
		rows := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		linked := certificatesAt(t, tn, rows[held[0]].ID)
		require.Len(t, linked, 1)
		requireRevoked(t, tn, linked[0].ID, revokedAt, keyCompromise)
		for _, arn := range []string{withheld[0], alb} {
			require.Contains(t, rows, arn)
			at := certificatesAt(t, tn, rows[arn].ID)
			require.Len(t, at, 1)
			require.Equal(t, linked[0].ID, at[0].ID)
		}
		require.Equal(t, 1, count(got.JSON200.CertificatesFoundCount))
		require.Equal(t, 3, count(got.JSON200.InstallationsFoundCount))
	})

	t.Run("should say to delete a revoked certificate that ACM withholds and Infisical never discovered", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		acct.seed(t, aws.Region, aws.ACMCertificate{DomainName: targetName(), Status: "REVOKED", WithholdBody: true})

		// Action
		got := rescan(t, tn, proj, acct)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Equal(t, "AWS Certificate Manager in "+aws.Region+" ("+acct.Name+"): 1 certificate is revoked and AWS Certificate Manager no longer returns it, so Infisical couldn't add it. To stop this message, delete it from AWS Certificate Manager. If an AWS resource uses it, remove it from that resource first.", scanMessage(got))
		require.Equal(t, 0, count(got.JSON200.CertificatesFoundCount))
		require.Empty(t, pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID))
	})

	t.Run("should keep Infisical's status when a certificate Infisical issued is revoked in ACM", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := pki.NewGraph(t, tn)
		issued := g.Issue(t, pki.ServerCertificate(targetName()))
		acct := newACMAccount(t, tn)
		arns := acct.seed(t, aws.Region, aws.ACMCertificate{Certificate: issued.Certificate, Status: "REVOKED"})

		// Action
		got := rescan(t, tn, g.Project, acct)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		row := pki.ACMInstallations(t, tn.Admin, g.Project, acct.AccountID)[arns[0]]
		linked := certificatesAt(t, tn, row.ID)
		require.Len(t, linked, 1)
		require.Equal(t, issued.ID, linked[0].ID)
		require.Equal(t, "active", pki.ReadCertificate(t, tn.Admin, issued.ID).JSON200.Certificate.Status)
	})
}

// requireRevoked requires the inventory to show the certificate revoked at the time and
// for the CRL reason code given.
func requireRevoked(t *testing.T, tn *harness.Tenant, certID uuid.UUID, at time.Time, reason float32) {
	t.Helper()
	got := pki.ReadCertificate(t, tn.Admin, certID).JSON200.Certificate
	require.Equal(t, "revoked", got.Status)
	require.NotNil(t, got.RevokedAt)
	require.WithinDuration(t, at, *got.RevokedAt, 0)
	require.Equal(t, &reason, got.RevocationReason)
}

func TestPkiDiscoveryAwsAcm_Removal(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should remove a deleted ALB's installation, audit and count it, and keep its certificate, now unattached", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		alb := acct.loadBalancerARN(aws.Region)
		arns := acct.seed(t, aws.Region, aws.ACMCertificate{DomainName: targetName(), InUseBy: []string{alb}})
		rescan(t, tn, proj, acct)
		before := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		require.Contains(t, before, alb)
		certID := certificatesAt(t, tn, before[arns[0]].ID)[0].ID
		body := acct.cp.CertificatesIn(t, aws.Region)[arns[0]].Certificate
		acct.cp.Seed(t, aws.SeedACMCertificatesIn(aws.Region, aws.ACMCertificate{ARN: arns[0], Certificate: body}))

		// Action
		got := rescan(t, tn, proj, acct)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Equal(t, 1, count(got.JSON200.InstallationsRemovedCount))
		after := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		require.NotContains(t, after, alb)
		require.Contains(t, after, arns[0])
		require.Equal(t, new(false), listedInstallations(t, tn, proj)[arns[0]].LocationDetails.InUse)
		require.True(t, certificateExists(t, tn, certID))
		removed := before[alb].ID.String()
		events := fixture.WaitForAuditEvents(t, tn, "delete-pki-installation", 1, func(e fixture.AuditEvent) bool {
			return e.Metadata["installationId"] == removed
		})
		require.Equal(t, "platform", events[0].ActorType)
	})

	t.Run("should remove a deleted ACM certificate's installation and keep the certificate in the inventory", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		arns := acct.seed(t, aws.Region, aws.ACMCertificate{DomainName: targetName()}, aws.ACMCertificate{DomainName: targetName()})
		rescan(t, tn, proj, acct)
		before := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		certID := certificatesAt(t, tn, before[arns[1]].ID)[0].ID
		acct.cp.Seed(t, aws.RemoveACMCertificateIn(aws.Region, arns[1]))

		// Action
		got := rescan(t, tn, proj, acct)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Equal(t, 1, count(got.JSON200.InstallationsRemovedCount))
		after := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		require.NotContains(t, after, arns[1])
		require.Contains(t, after, arns[0])
		require.True(t, certificateExists(t, tn, certID))
	})

	t.Run("should remove nothing when the region is read only in part", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		alb := acct.loadBalancerARN(aws.Region)
		arns := acct.seed(t, aws.Region, aws.ACMCertificate{DomainName: targetName(), InUseBy: []string{alb}})
		rescan(t, tn, proj, acct)
		before := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		require.Len(t, before, 2)
		acct.cp.Seed(t, aws.Deny(aws.ACM, "DescribeCertificate"))

		// Action
		got := rescan(t, tn, proj, acct)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Equal(t, 1, int(got.JSON200.TargetsFailedCount), "a region read in part counts too")
		require.Equal(t, "AWS Certificate Manager in us-east-1 ("+acct.Name+"): 1 certificate could not be read. The connection is not allowed to call acm:DescribeCertificate in this region (AccessDeniedException). "+acmGrant, scanMessage(got))
		require.Equal(t, 0, count(got.JSON200.InstallationsRemovedCount))
		require.Equal(t, before, pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID))
		require.Contains(t, before, arns[0])
	})

	t.Run("should remove nothing when the region could not be read", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		acct.seed(t, aws.Region, aws.ACMCertificate{DomainName: targetName()})
		rescan(t, tn, proj, acct)
		before := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		require.Len(t, before, 1)
		acct.cp.Seed(t, aws.Deny(aws.ACM, "ListCertificates"))

		// Action
		got := rescan(t, tn, proj, acct)

		// Assert
		require.Equal(t, "failed", got.JSON200.Status)
		require.Equal(t, 0, count(got.JSON200.InstallationsRemovedCount))
		require.Equal(t, before, pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID))
	})
}

// acmUnavailable is the body ACM answers 503 with
// (https://docs.aws.amazon.com/acm/latest/APIReference/CommonErrors.html).
const acmUnavailable = `{"__type":"ServiceUnavailable","message":"The service is temporarily unavailable. Try again later."}`

// stsError is an STS Query error body for code.
func stsError(kind, code, message string) string {
	return `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>` + kind + `</Type><Code>` + code +
		`</Code><Message>` + message + `</Message></Error><RequestId>` + uuid.NewString() + `</RequestId></ErrorResponse>`
}

func TestPkiDiscoveryAwsAcm_Faults(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should import every certificate when ACM throttles below Infisical's own pace", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Infisical paces ACM at its documented quotas (8 lists, 10 describes and 10 downloads
			a second). The fake allows 2 lists and 5 describes and downloads a second, so only the
			SDK's adaptive retry gets every call through. The fake returns at most 100 certificates
			a page, so 105 need two listing pages and at least 21 seconds at that rate, and the
			wait is 60 seconds.`)

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		arns := acct.seedDomains(t, aws.Region, 105)
		acct.cp.Seed(t, aws.CapACMListPage(aws.Region, 100))
		acct.cp.Seed(t, aws.ThrottleACM(aws.Region, map[string]float64{"ListCertificates": 2, "DescribeCertificate": 5, "GetCertificate": 5}))
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region}, acct)

		// Action
		triggerScan(t, tn, discovery)
		got := pki.ScanFinished(t, tn.Admin, discovery, wait.Timeout(60*time.Second))

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Equal(t, "complete", targetStatus(t, got, acct.Name, aws.Region), scanMessage(got))
		require.NotContains(t, scanMessage(got), "AWS limited")
		require.Empty(t, scanMessage(got))
		require.Equal(t, 105, count(got.JSON200.CertificatesFoundCount))
		rows := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		require.Len(t, rows, 105)
		for _, arn := range arns {
			require.Contains(t, rows, arn)
		}
	})

	t.Run("should complete a region when ACM answers 503 twice and then recovers", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		arns := acct.seedDomains(t, aws.Region, 3)
		acct.cp.ACM.Fail(t, http.MethodPost, "/", http.StatusServiceUnavailable, fakenet.Times(2), fakenet.Body(acmUnavailable))
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region}, acct)

		// Action
		got := scanned(t, tn, discovery)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Equal(t, "complete", targetStatus(t, got, acct.Name, aws.Region), scanMessage(got))
		require.Empty(t, scanMessage(got))
		rows := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		require.Len(t, rows, 3)
		for _, arn := range arns {
			require.Contains(t, rows, arn)
		}
		require.Equal(t, 2, countStatus(acct.cp.ACM.Calls(t), http.StatusServiceUnavailable), "both injected 503s reached Infisical")
	})

	t.Run("should keep the installations of a later listing page when ACM fails after the first page", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The fake returns at most 100 certificates a page and lists them by ARN, so the
			101st ARN is the one only the second page names.`)

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		arns := acct.seedDomains(t, aws.Region, 101)
		acct.cp.Seed(t, aws.CapACMListPage(aws.Region, 100))
		first := rescan(t, tn, proj, acct)
		require.Equal(t, "complete", targetStatus(t, first, acct.Name, aws.Region), scanMessage(first))
		before := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		require.Contains(t, before, arns[100])
		acct.cp.Seed(t, aws.UnavailableACM(aws.Region, map[string]aws.ACMOutage{"ListCertificates": aws.ACMOutageLaterPages}))

		// Action
		got := rescan(t, tn, proj, acct)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Equal(t, "partial", targetStatus(t, got, acct.Name, aws.Region))
		require.Contains(t, scanMessage(got), "removed nothing")
		require.Equal(t, 0, count(got.JSON200.InstallationsRemovedCount))
		require.Equal(t, before, pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID))
	})

	t.Run("should stop reading a region whose DescribeCertificate keeps failing, and remove nothing", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Infisical describes 5 certificates at a time and stops after 10 calls in a row fail
			for a reason a retry could clear, so it describes about 14 of the 40, each counted once
			however often the SDK retried it.`)

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		acct.seedDomains(t, aws.Region, 40)
		first := rescan(t, tn, proj, acct)
		require.Equal(t, "complete", targetStatus(t, first, acct.Name, aws.Region), scanMessage(first))
		before := pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID)
		require.Len(t, before, 40)
		acct.cp.Seed(t, aws.UnavailableACM(aws.Region, map[string]aws.ACMOutage{"DescribeCertificate": aws.ACMOutageEveryCall}))
		describedBefore := acct.cp.ACMInvocations(t, aws.Region, "DescribeCertificate")

		// Action
		got := rescan(t, tn, proj, acct)

		// Assert
		require.Equal(t, "completed", got.JSON200.Status, scanMessage(got))
		require.Equal(t, "partial", targetStatus(t, got, acct.Name, aws.Region))
		require.Contains(t, scanMessage(got), "kept failing")
		require.Contains(t, scanMessage(got), "removed nothing")
		require.Equal(t, 0, count(got.JSON200.InstallationsRemovedCount))
		require.Equal(t, before, pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID))
		require.Less(t, acct.cp.ACMInvocations(t, aws.Region, "DescribeCertificate")-describedBefore, 40, "Infisical stopped before describing every certificate")
	})

	t.Run("should say AWS STS is temporarily unavailable when STS throttles or fails in every region", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		acct.seed(t, aws.Region, aws.ACMCertificate{DomainName: targetName()})
		acct.cp.STSRegion(t, aws.Region).Fail(t, http.MethodPost, "/", http.StatusBadRequest,
			fakenet.Body(stsError("Sender", "Throttling", "Rate exceeded")))
		acct.cp.STSRegion(t, "us-east-2").Fail(t, http.MethodPost, "/", http.StatusServiceUnavailable,
			fakenet.Body(stsError("Receiver", "ServiceUnavailable", "The service is temporarily unavailable. Try again later.")))
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region, "us-east-2"}, acct)

		// Action
		got := scanned(t, tn, discovery)

		// Assert
		require.Equal(t, "failed", got.JSON200.Status)
		require.Contains(t, scanMessage(got), "AWS STS is temporarily unavailable")
		require.NotContains(t, scanMessage(got), "trust policy")
		require.NotContains(t, scanMessage(got), "rejected the AWS connection's session")
		require.Equal(t, 2, int(got.JSON200.TargetsScannedCount))
		require.Equal(t, 2, int(got.JSON200.TargetsFailedCount))
		require.Positive(t, countStatus(acct.cp.STSRegion(t, "us-east-2").Calls(t), http.StatusServiceUnavailable), "the lookup moved on to the next region")
		require.Zero(t, acct.cp.ACM.Received(t, http.MethodPost, "/"), "no region is read without the account")
		require.Empty(t, pki.ACMInstallations(t, tn.Admin, proj, acct.AccountID))
	})
}

// countStatus is how many of the calls were answered with status.
func countStatus(calls []fakenet.Call, status int) int {
	n := 0
	for _, c := range calls {
		if c.Status == status {
			n++
		}
	}
	return n
}

func TestPkiDiscoveryAwsAcm_Trigger(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a second manual scan of a job within a day and keep the first", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		discovery := newACMDiscovery(t, tn, proj, []string{aws.Region}, acct)
		first := scanned(t, tn, discovery)

		// Action
		res, err := tn.Admin.API.TriggerPkiDiscoveryScanWithResponse(t.Context(), discovery)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Regexp(t, `^This job completed a scan less than 24 hours ago\. You can run a manual scan again after \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\.$`, apierr.Message(res.Body))
		latest := pki.ScanFinished(t, tn.Admin, discovery)
		require.Equal(t, first.JSON200.Id, latest.JSON200.Id)
	})

	t.Run("should refuse a scan while an ACM scan runs in the project", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The fake waits 10 seconds before answering each ListCertificates call and Infisical
			lists twice, so the first scan holds the project's scan slot for at least 20 seconds
			after it starts. Both triggers share an 8-second budget that starts before the first.`)

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		acct := newACMAccount(t, tn)
		acct.cp.Seed(t, aws.SlowACM(aws.Region, map[string]time.Duration{"ListCertificates": 10 * time.Second}))
		running := newACMDiscovery(t, tn, proj, []string{aws.Region}, acct)
		other := newACMDiscovery(t, tn, proj, []string{aws.Region}, acct)
		ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
		defer cancel()
		first, err := tn.Admin.API.TriggerPkiDiscoveryScanWithResponse(ctx, running)
		require.NoError(t, err, "triggering the first scan to establish overlap")
		require.Equalf(t, http.StatusOK, first.StatusCode(), "triggering the first scan: %s", apierr.Body(first.Body))

		// Action
		res, err := tn.Admin.API.TriggerPkiDiscoveryScanWithResponse(ctx, other)

		// Assert
		require.NoError(t, err, "the competing trigger has to answer while the first scan is certain to hold the slot")
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Another discovery job is running or waiting to start a scan. Wait for it to finish, then try again.", apierr.Message(res.Body))
		state, err := tn.Admin.API.GetPkiDiscoveryWithResponse(t.Context(), other)
		require.NoError(t, err)
		require.NotNil(t, state.JSON200)
		require.Nil(t, state.JSON200.LastScanStatus)
	})
}

// refusal is a 400's message, or a 422's first issue as "<path>: <message>", so a test
// reads either refusal the same way.
func refusal(t *testing.T, body []byte) string {
	t.Helper()
	var out struct {
		Message json.RawMessage `json:"message"`
	}
	require.NoError(t, json.Unmarshal(body, &out), apierr.Body(body))
	var issues []struct {
		Path    []any  `json:"path"`
		Message string `json:"message"`
	}
	if json.Unmarshal(out.Message, &issues) != nil || len(issues) == 0 {
		return apierr.Message(body)
	}
	path := make([]string, len(issues[0].Path))
	for i, p := range issues[0].Path {
		path[i] = fmt.Sprint(p)
	}
	return strings.Join(path, ".") + ": " + issues[0].Message
}
