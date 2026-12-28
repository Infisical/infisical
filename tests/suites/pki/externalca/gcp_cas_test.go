package externalca_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func seedGcpCasPool(t *testing.T, gcp *oauth.GCPControlPlane, pool oauth.GCPCaPool) {
	t.Helper()
	gcp.CAService.Seed(t, oauth.SeedGCPCaPool(pool))
}

func gcpCasBody(proj *pki.Project, conn *fixture.AppConnection, pool string) map[string]any {
	return map[string]any{
		"projectId": proj.ID, "name": "gcp-cas-" + id.Short(), "status": "active",
		"configuration": map[string]any{"appConnectionId": conn.ID, "caPoolName": pool},
	}
}

func createGcpCas(t *testing.T, as *harness.Principal, body map[string]any) *api.CreateGcpCasCertificateAuthorityV1Response {
	t.Helper()
	res, err := as.API.CreateGcpCasCertificateAuthorityV1WithBodyWithResponse(t.Context(), "application/json", bytes.NewReader(jsonBody(t, body)))
	require.NoError(t, err)
	return res
}

func updateGcpCas(t *testing.T, as *harness.Principal, caID uuid.UUID, body map[string]any) *api.UpdateGcpCasCertificateAuthorityV1Response {
	t.Helper()
	res, err := as.API.UpdateGcpCasCertificateAuthorityV1WithBodyWithResponse(t.Context(), caID, "application/json", bytes.NewReader(jsonBody(t, body)))
	require.NoError(t, err)
	return res
}

func readGcpCas(t *testing.T, as *harness.Principal, caID uuid.UUID) map[string]any {
	t.Helper()
	res, err := as.API.GetGcpCasCertificateAuthorityV1WithResponse(t.Context(), caID)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "reading the CA: %s", apierr.Body(res.Body))
	return decode(t, res.Body)
}

// caRefusal is the message a caller without the role on the CA gets, naming the CA and who can grant the role.
func caRefusal(t *testing.T, tn *harness.Tenant, caID uuid.UUID, role, action string) string {
	t.Helper()
	name := readGcpCas(t, tn.Admin, caID)["name"].(string)
	return fmt.Sprintf("You need %s access on certificate authority '%s' to %s. An Admin of this certificate authority can grant it under Manage Access, and a Product Admin can use Get admin access to become one.", role, name, action)
}

// gcpCasCAs is the names of the Google Cloud CA Service CAs in the tenant's Certificate
// Manager project.
func gcpCasCAs(t *testing.T, tn *harness.Tenant) []string {
	t.Helper()
	res, err := tn.Admin.API.ListGcpCasCertificateAuthoritiesV1WithResponse(t.Context(), nil)
	require.NoError(t, err)
	require.Equalf(t, http.StatusOK, res.StatusCode(), "listing the CAs: %s", apierr.Body(res.Body))
	var cas []struct {
		Name string `json:"name"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &cas))
	names := []string{}
	for _, ca := range cas {
		names = append(names, ca.Name)
	}
	return names
}

// newGcpCasCA is a Google Cloud CA Service CA on an Enterprise pool of a new connection's
// own, with no profile issuing from it.
func newGcpCasCA(t *testing.T, proj *pki.Project, policy *oauth.GCPIssuancePolicy) pki.GcpCasCA {
	t.Helper()
	return pki.NewGcpCasCA(t, proj, oauth.GCPCaPool{Tier: oauth.GCPTierEnterprise, IssuancePolicy: policy})
}

// gcpCasRig is a pki.GcpCasCA and a profile and application to order from it.
type gcpCasRig struct {
	pki.GcpCasCA
	o orderIssuer
}

func newGcpCasRig(t *testing.T, tn *harness.Tenant, policy *oauth.GCPIssuancePolicy) gcpCasRig {
	t.Helper()
	return newGcpCasRigOn(t, tn, oauth.GCPCaPool{Tier: oauth.GCPTierEnterprise, IssuancePolicy: policy})
}

func newGcpCasRigOn(t *testing.T, tn *harness.Tenant, pool oauth.GCPCaPool) gcpCasRig {
	t.Helper()
	proj := pki.CertManager(t, tn)
	ca := pki.NewGcpCasCA(t, proj, pool)
	return gcpCasRig{GcpCasCA: ca, o: newOrderIssuer(t, proj, ca.CA)}
}

func TestGcpCasCA_Manage(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should create the CA with the pool's tier and return it on read and list", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		conn, gcp := pki.NewGcpCasConnection(t, tn)
		pool := pki.GcpCasPoolName()
		seedGcpCasPool(t, gcp, oauth.GCPCaPool{Name: pool, Tier: oauth.GCPTierEnterprise})
		body := gcpCasBody(proj, conn, pool)

		// Action
		res := createGcpCas(t, tn.Admin, body)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		created := decode(t, res.Body)
		want := map[string]any{"appConnectionId": conn.ID.String(), "caPoolName": pool, "tier": "enterprise"}
		require.Equal(t, want, created["configuration"])
		require.Equal(t, "gcp-cas", created["type"])
		require.Equal(t, "active", created["status"])
		caID, err := uuid.Parse(created["id"].(string))
		require.NoError(t, err)
		require.Equal(t, want, readGcpCas(t, tn.Admin, caID)["configuration"])
		require.Equal(t, []string{body["name"].(string)}, gcpCasCAs(t, tn))
		require.Equal(t, 1, gcp.CAService.Received(t, http.MethodGet, "/v1/"+pool))
	})

	t.Run("should create the CA on a DevOps pool with the tier Google reports", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		conn, gcp := pki.NewGcpCasConnection(t, tn)
		pool := pki.GcpCasPoolName()
		seedGcpCasPool(t, gcp, oauth.GCPCaPool{Name: pool, Tier: oauth.GCPTierDevOps})

		// Action
		res := createGcpCas(t, tn.Admin, gcpCasBody(proj, conn, pool))

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		want := map[string]any{"appConnectionId": conn.ID.String(), "caPoolName": pool, "tier": "devops"}
		require.Equal(t, want, decode(t, res.Body)["configuration"])
		caID, err := uuid.Parse(decode(t, res.Body)["id"].(string))
		require.NoError(t, err)
		require.Equal(t, want, readGcpCas(t, tn.Admin, caID)["configuration"])
		require.Equal(t, 1, gcp.CAService.Received(t, http.MethodGet, "/v1/"+pool))
	})

	t.Run("should point the CA at another pool the account can issue from", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		other := pki.GcpCasPoolName()
		seedGcpCasPool(t, r.GCP, oauth.GCPCaPool{Name: other, Tier: oauth.GCPTierEnterprise})

		// Action
		res := updateGcpCas(t, tn.Admin, r.ID, map[string]any{"configuration": map[string]any{"appConnectionId": r.Conn.ID, "caPoolName": other}})

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		want := map[string]any{"appConnectionId": r.Conn.ID.String(), "caPoolName": other, "tier": "enterprise"}
		require.Equal(t, want, decode(t, res.Body)["configuration"])
		require.Equal(t, want, readGcpCas(t, tn.Admin, r.ID)["configuration"])
	})

	t.Run("should refuse pointing the CA at a pool of the other tier", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Infisical allows or refuses revocation by the CA's tier for every certificate the CA
			issued, so a CA that moved to the other tier would answer wrongly for its older certificates.`)

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		before := readGcpCas(t, tn.Admin, r.ID)["configuration"]
		other := pki.GcpCasPoolName()
		seedGcpCasPool(t, r.GCP, oauth.GCPCaPool{Name: other, Tier: oauth.GCPTierDevOps})

		// Action
		res := updateGcpCas(t, tn.Admin, r.ID, map[string]any{"configuration": map[string]any{"appConnectionId": r.Conn.ID, "caPoolName": other}})

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Contains(t, apierr.Body(res.Body), "is a DevOps tier pool, but this certificate authority was created on an Enterprise tier pool")
		require.Equal(t, before, readGcpCas(t, tn.Admin, r.ID)["configuration"])
	})

	t.Run("should keep the CA's pool when the new pool is refused", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		csrOnly := pki.GcpCasPoolName()
		seedGcpCasPool(t, r.GCP, oauth.GCPCaPool{Name: csrOnly, IssuancePolicy: &oauth.GCPIssuancePolicy{
			AllowedIssuanceModes: &oauth.GCPIssuanceModes{AllowCsrBasedIssuance: true},
		}})

		// Action
		res := updateGcpCas(t, tn.Admin, r.ID, map[string]any{"configuration": map[string]any{"appConnectionId": r.Conn.ID, "caPoolName": csrOnly}})

		// Assert
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, "CA pool '"+csrOnly+"' does not allow config-based issuance, which Infisical uses to request certificates. In the pool's issuance policy, allow certificate requests that use a config (allowConfigBasedIssuance), then try again.", apierr.Message(res.Body))
		require.Equal(t, r.Pool, readGcpCas(t, tn.Admin, r.ID)["configuration"].(map[string]any)["caPoolName"])
	})

	t.Run("should delete the CA without calling Google", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ca := newGcpCasCA(t, pki.CertManager(t, tn), nil)
		calls := len(ca.GCP.CAService.Calls(t))

		// Action
		res, err := tn.Admin.API.DeleteGcpCasCertificateAuthorityV1WithResponse(t.Context(), ca.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		got, err := tn.Admin.API.GetGcpCasCertificateAuthorityV1WithResponse(t.Context(), ca.ID)
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, got.StatusCode())
		require.Empty(t, gcpCasCAs(t, tn))
		require.Len(t, ca.GCP.CAService.Calls(t), calls)
	})

	t.Run("should store a new name and status without reading the pool at Google", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ca := newGcpCasCA(t, pki.CertManager(t, tn), nil)
		calls := len(ca.GCP.CAService.Calls(t))
		name := "gcp-cas-renamed-" + id.Short()

		// Action
		res := updateGcpCas(t, tn.Admin, ca.ID, map[string]any{"name": name, "status": "disabled"})

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		got := readGcpCas(t, tn.Admin, ca.ID)
		require.Equal(t, name, got["name"])
		require.Equal(t, "disabled", got["status"])
		require.Equal(t, map[string]any{"appConnectionId": ca.Conn.ID.String(), "caPoolName": ca.Pool, "tier": "enterprise"}, got["configuration"])
		require.Len(t, ca.GCP.CAService.Calls(t), calls)
	})

	t.Run("should not read the pool again when an update repeats the CA's connection and pool", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `An edit form sends the configuration back with every save, so a rename must not
			depend on Google answering.`)

		// Setup
		tn := h.NewTenant(t)
		ca := newGcpCasCA(t, pki.CertManager(t, tn), nil)
		calls := len(ca.GCP.CAService.Calls(t))
		name := "gcp-cas-renamed-" + id.Short()

		// Action
		res := updateGcpCas(t, tn.Admin, ca.ID, map[string]any{"name": name, "configuration": map[string]any{"appConnectionId": ca.Conn.ID, "caPoolName": ca.Pool}})

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, name, readGcpCas(t, tn.Admin, ca.ID)["name"])
		require.Len(t, ca.GCP.CAService.Calls(t), calls)
	})

	t.Run("should refuse to delete the CA while a profile issues from it and keep both", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		name := readGcpCas(t, tn.Admin, r.ID)["name"].(string)

		// Action
		res, err := tn.Admin.API.DeleteGcpCasCertificateAuthorityV1WithResponse(t.Context(), r.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, "Cannot delete CA '"+name+"' as it is currently in use by the following certificate profiles: "+r.o.Profile.Slug+". Please remove this CA from these profiles before deleting it.", apierr.Message(res.Body))
		require.Equal(t, []string{name}, gcpCasCAs(t, tn))
		profile, err := tn.Admin.API.GetCertificateProfileWithResponse(t.Context(), r.o.Profile.ID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, profile.StatusCode(), "reading the profile: %s", apierr.Body(profile.Body))
	})

	t.Run("should list the CA among the project's certificate authorities with its type and status", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ca := newGcpCasCA(t, pki.CertManager(t, tn), nil)
		name := readGcpCas(t, tn.Admin, ca.ID)["name"].(string)

		// Action
		res, err := tn.Admin.API.ListCertificateAuthoritiesV1GeneralWithResponse(t.Context(), nil)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "listing CAs: %s", apierr.Body(res.Body))
		type listed struct {
			ID     string `json:"id"`
			Name   string `json:"name"`
			Type   string `json:"type"`
			Status string `json:"status"`
		}
		var body struct {
			CertificateAuthorities []listed `json:"certificateAuthorities"`
		}
		require.NoError(t, json.Unmarshal(res.Body, &body))
		require.Equal(t, []listed{{ID: ca.ID.String(), Name: name, Type: "gcp-cas", Status: "active"}}, body.CertificateAuthorities)
	})
}

func TestGcpCasCA_AuditLog(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should record the CA's creation, update and deletion with the admin and the CA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		ca := newGcpCasCA(t, pki.CertManager(t, tn), nil)
		name := "gcp-cas-renamed-" + id.Short()

		// Action
		upd := updateGcpCas(t, tn.Admin, ca.ID, map[string]any{"name": name, "status": "disabled"})
		require.Equalf(t, http.StatusOK, upd.StatusCode(), "updating the CA: %s", apierr.Body(upd.Body))
		del, err := tn.Admin.API.DeleteGcpCasCertificateAuthorityV1WithResponse(t.Context(), ca.ID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, del.StatusCode(), "deleting the CA: %s", apierr.Body(del.Body))

		// Assert
		fixture.RequireAuditedBy(t, tn, tn.Admin, "create-certificate-authority", "caId", ca.ID.String())
		updated := fixture.RequireAuditedBy(t, tn, tn.Admin, "update-certificate-authority", "caId", ca.ID.String())
		require.Equal(t, name, updated["name"])
		require.Equal(t, "disabled", updated["status"])
		fixture.RequireAuditedBy(t, tn, tn.Admin, "delete-certificate-authority", "caId", ca.ID.String())
	})

	t.Run("should record an order with the operator and its request, and a revocation with its reason", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)

		// Action
		reqID := r.o.order(t, pki.ServerCertificate(id.Short()+".cas.test")).JSON200.CertificateRequestId
		got := r.o.Settled(t, reqID)
		require.Equalf(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, got.JSON200.Status, "error: %v", got.JSON200.ErrorMessage)
		certID := uuid.MustParse(*got.JSON200.CertificateId)
		res := pki.RevokeRequest(t, tn.Admin, certID, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))

		// Assert
		ordered := fixture.RequireAuditedBy(t, tn, r.o.Operator, "order-certificate-from-profile", "certificateRequestId", reqID)
		require.Equal(t, r.o.Profile.ID.String(), ordered["certificateProfileId"])
		require.Equal(t, r.o.App.ID.String(), ordered["applicationId"])
		require.Equal(t, "pending", ordered["status"])
		revoked := fixture.RequireAuditedBy(t, tn, tn.Admin, "revoke-cert", "certId", certID.String())
		require.Equal(t, string(api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE), revoked["revocationReason"])
		require.Equal(t, pki.ReadCertificate(t, tn.Admin, certID).JSON200.Certificate.SerialNumber, revoked["serialNumber"])
	})
}

func TestGcpCasCA_Validate(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	// refused creates a CA on a pool the seed shapes and requires a readable 400 that
	// stores nothing.
	refused := func(t *testing.T, seed func(gcp *oauth.GCPControlPlane, pool string)) (pool, message string) {
		t.Helper()
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		conn, gcp := pki.NewGcpCasConnection(t, tn)
		pool = pki.GcpCasPoolName()
		seed(gcp, pool)

		res := createGcpCas(t, tn.Admin, gcpCasBody(proj, conn, pool))

		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		message = apierr.Message(res.Body)
		require.NotContains(t, message, "Request failed with status code")
		require.Empty(t, gcpCasCAs(t, tn))
		return pool, message
	}

	t.Run("should refuse a pool Google has no record of, naming it", func(t *testing.T) {
		t.Parallel()

		spec.Why(t, `Google answers 404 only inside a project the account can reach; for any
			other project it answers 403, so another pool of the project is seeded.`)

		// Setup + Action
		pool, message := refused(t, func(gcp *oauth.GCPControlPlane, _ string) {
			seedGcpCasPool(t, gcp, oauth.GCPCaPool{Name: pki.GcpCasPoolName()})
		})

		// Assert
		require.Contains(t, message, pool)
		require.Contains(t, message, "has no CA pool")
	})

	t.Run("should refuse a pool the service account may not read", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Google answers "Read access to project <p> was denied" without naming the
			pool or the permission, and answers 403 too for a project or location that doesn't
			exist, so the message names the permission and asks to check both.`)

		// Setup + Action
		pool, message := refused(t, func(gcp *oauth.GCPControlPlane, pool string) {
			seedGcpCasPool(t, gcp, oauth.GCPCaPool{Name: pool})
			gcp.CAService.Seed(t, oauth.DenyGCPPermissions(oauth.GCPPermCaPoolsGet))
		})

		// Assert
		require.Equal(t, "Google denied the GCP connection permission to check CA pool '"+pool+"': Read access to project "+pki.GcpCasProject+" was denied. Check that the project and location in the CA pool name exist. Google answers this way when either doesn't. Also check that the connection's service account has privateca.caPools.get on the CA pool, and that no VPC Service Controls perimeter blocks Infisical.", message)
	})

	t.Run("should refuse a pool in a project where the CA Service API is off", func(t *testing.T) {
		t.Parallel()

		// Setup + Action
		_, message := refused(t, func(gcp *oauth.GCPControlPlane, pool string) {
			seedGcpCasPool(t, gcp, oauth.GCPCaPool{Name: pool})
			gcp.CAService.Seed(t, oauth.DisableGCPCAServiceAPI(pki.GcpCasProject))
		})

		// Assert
		require.Contains(t, message, pki.GcpCasProject)
	})

	t.Run("should refuse a pool whose issuance policy forbids config-based issuance", func(t *testing.T) {
		t.Parallel()

		// Setup + Action
		pool, message := refused(t, func(gcp *oauth.GCPControlPlane, pool string) {
			seedGcpCasPool(t, gcp, oauth.GCPCaPool{Name: pool, IssuancePolicy: &oauth.GCPIssuancePolicy{
				AllowedIssuanceModes: &oauth.GCPIssuanceModes{AllowCsrBasedIssuance: true},
			}})
		})

		// Assert
		require.Equal(t, "CA pool '"+pool+"' does not allow config-based issuance, which Infisical uses to request certificates. In the pool's issuance policy, allow certificate requests that use a config (allowConfigBasedIssuance), then try again.", message)
	})

	t.Run("should refuse a pool whose tier Google reports as unspecified, naming the tier", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Google's API can answer TIER_UNSPECIFIED, which the fake never stores, so the pool
			read is answered by a rule.`)

		// Setup + Action
		pool, message := refused(t, func(gcp *oauth.GCPControlPlane, pool string) {
			seedGcpCasPool(t, gcp, oauth.GCPCaPool{Name: pool})
			gcp.CAService.Fail(t, http.MethodGet, "/v1/"+pool, http.StatusOK, fakenet.Body(`{"name":"`+pool+`","tier":"TIER_UNSPECIFIED"}`))
		})

		// Assert
		require.Equal(t, "Google Cloud CA Service returned tier 'TIER_UNSPECIFIED' for CA pool '"+pool+"'. Only Enterprise and DevOps tier pools are supported.", message)
	})

	t.Run("should refuse a pool name that is not a full resource name without calling Google", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		conn, gcp := pki.NewGcpCasConnection(t, tn)

		// Action
		res := createGcpCas(t, tn.Admin, gcpCasBody(proj, conn, "pool-"+id.Short()))

		// Assert
		require.Equalf(t, http.StatusUnprocessableEntity, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Contains(t, string(res.Body), `"path":["configuration","caPoolName"]`)
		require.Contains(t, string(res.Body), "CA pool name must be the pool's full resource name, in the format projects/{project}/locations/{location}/caPools/{pool}")
		require.Empty(t, gcp.CAService.Calls(t))
		require.Empty(t, gcpCasCAs(t, tn))
	})
}

func TestGcpCasCA_Permissions(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	// member is a project member without the certificate-authorities permissions.
	member := func(t *testing.T, tn *harness.Tenant) *harness.Principal {
		t.Helper()
		m := tn.NewUser(t, harness.WithName("member"))
		pki.CertManager(t, tn).Grant(t, m)
		return m
	}

	t.Run("should refuse a member creating a CA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		conn, gcp := pki.NewGcpCasConnection(t, tn)
		pool := pki.GcpCasPoolName()
		seedGcpCasPool(t, gcp, oauth.GCPCaPool{Name: pool})

		// Action
		res := createGcpCas(t, member(t, tn), gcpCasBody(proj, conn, pool))

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, "You are not allowed to create on certificate-authorities", apierr.Message(res.Body))
		require.Empty(t, gcpCasCAs(t, tn))
		require.Empty(t, gcp.CAService.Calls(t))
	})

	t.Run("should refuse a member repointing a CA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)
		other := pki.GcpCasPoolName()
		seedGcpCasPool(t, r.GCP, oauth.GCPCaPool{Name: other})

		// Action
		res := updateGcpCas(t, member(t, tn), r.ID, map[string]any{"configuration": map[string]any{"appConnectionId": r.Conn.ID, "caPoolName": other}})

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, caRefusal(t, tn, r.ID, "Operator or Admin", "change it"), apierr.Message(res.Body))
		require.Equal(t, r.Pool, readGcpCas(t, tn.Admin, r.ID)["configuration"].(map[string]any)["caPoolName"])
	})

	t.Run("should refuse a member deleting a CA", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		r := newGcpCasRig(t, tn, nil)

		// Action
		res, err := member(t, tn).API.DeleteGcpCasCertificateAuthorityV1WithResponse(t.Context(), r.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, caRefusal(t, tn, r.ID, "Admin", "delete it"), apierr.Message(res.Body))
		require.Equal(t, r.Pool, readGcpCas(t, tn.Admin, r.ID)["configuration"].(map[string]any)["caPoolName"])
	})
}
