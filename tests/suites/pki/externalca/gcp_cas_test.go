package externalca_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/oauth"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// gcpCasProject is the Google Cloud project of every test's pools. Each connection
// impersonates a service account of its own, which is what scopes the fake, so tests
// sharing the project never see each other's pools.
const gcpCasProject = "harness-project"

func gcpCasPoolName() string {
	return oauth.GCPCaPoolName(gcpCasProject, "us-central1", "pool-"+id.Short())
}

// newGcpCasConnection is a GCP connection of the tenant's and the CA Service its
// service account reaches, with no pools yet.
func newGcpCasConnection(t *testing.T, tn *harness.Tenant) (*fixture.AppConnection, *oauth.GCPControlPlane) {
	t.Helper()
	conn := fixture.NewAppConnection(t, tn, fixture.GCPServiceAccountAppConnection(tn))
	return conn, oauth.OpenGCP(t, conn.FakenetAdmin(t), fixture.GCPServiceAccountEmail(tn, conn.Nonce()))
}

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

// gcpCasCA is a Google Cloud CA Service CA on a pool of a new connection's own, with no
// profile issuing from it.
type gcpCasCA struct {
	ID   uuid.UUID
	Conn *fixture.AppConnection
	GCP  *oauth.GCPControlPlane
	Pool string
}

func newGcpCasCA(t *testing.T, tn *harness.Tenant, proj *pki.Project, policy *oauth.GCPIssuancePolicy) gcpCasCA {
	t.Helper()
	return newGcpCasCAOn(t, tn, proj, oauth.GCPCaPool{Tier: oauth.GCPTierEnterprise, IssuancePolicy: policy})
}

// newGcpCasCAOn is a gcpCasCA on a pool seeded as pool, under a name of its own.
func newGcpCasCAOn(t *testing.T, tn *harness.Tenant, proj *pki.Project, pool oauth.GCPCaPool) gcpCasCA {
	t.Helper()
	conn, gcp := newGcpCasConnection(t, tn)
	pool.Name = gcpCasPoolName()
	seedGcpCasPool(t, gcp, pool)
	res := createGcpCas(t, tn.Admin, gcpCasBody(proj, conn, pool.Name))
	require.Equalf(t, http.StatusOK, res.StatusCode(), "creating a Google Cloud CA Service CA: %s", apierr.Body(res.Body))
	caID, err := uuid.Parse(decode(t, res.Body)["id"].(string))
	require.NoError(t, err)
	return gcpCasCA{ID: caID, Conn: conn, GCP: gcp, Pool: pool.Name}
}

// gcpCasRig is a gcpCasCA and a profile and application to order from it.
type gcpCasRig struct {
	gcpCasCA
	o orderIssuer
}

func newGcpCasRig(t *testing.T, tn *harness.Tenant, policy *oauth.GCPIssuancePolicy) gcpCasRig {
	t.Helper()
	return newGcpCasRigOn(t, tn, oauth.GCPCaPool{Tier: oauth.GCPTierEnterprise, IssuancePolicy: policy})
}

func newGcpCasRigOn(t *testing.T, tn *harness.Tenant, pool oauth.GCPCaPool) gcpCasRig {
	t.Helper()
	proj := pki.CertManager(t, tn)
	ca := newGcpCasCAOn(t, tn, proj, pool)
	return gcpCasRig{gcpCasCA: ca, o: newOrderIssuer(t, proj, pki.CA{ID: ca.ID})}
}

func TestGcpCasCA_Manage(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should create the CA with the pool's tier and return it on read and list", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		conn, gcp := newGcpCasConnection(t, tn)
		pool := gcpCasPoolName()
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
		conn, gcp := newGcpCasConnection(t, tn)
		pool := gcpCasPoolName()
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
		other := gcpCasPoolName()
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
		other := gcpCasPoolName()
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
		csrOnly := gcpCasPoolName()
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
		ca := newGcpCasCA(t, tn, pki.CertManager(t, tn), nil)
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
		conn, gcp := newGcpCasConnection(t, tn)
		pool = gcpCasPoolName()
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
			seedGcpCasPool(t, gcp, oauth.GCPCaPool{Name: gcpCasPoolName()})
		})

		// Assert
		require.Contains(t, message, pool)
		require.Contains(t, message, "has no CA pool")
	})

	t.Run("should refuse a pool the service account may not read", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Google answers "Read access to project <p> was denied" without naming the
			pool or the permission, so the message is only required to name the project.`)

		// Setup + Action
		_, message := refused(t, func(gcp *oauth.GCPControlPlane, pool string) {
			seedGcpCasPool(t, gcp, oauth.GCPCaPool{Name: pool})
			gcp.CAService.Seed(t, oauth.DenyGCPPermissions(oauth.GCPPermCaPoolsGet))
		})

		// Assert
		require.Contains(t, message, gcpCasProject)
	})

	t.Run("should refuse a pool in a project where the CA Service API is off", func(t *testing.T) {
		t.Parallel()

		// Setup + Action
		_, message := refused(t, func(gcp *oauth.GCPControlPlane, pool string) {
			seedGcpCasPool(t, gcp, oauth.GCPCaPool{Name: pool})
			gcp.CAService.Seed(t, oauth.DisableGCPCAServiceAPI(gcpCasProject))
		})

		// Assert
		require.Contains(t, message, gcpCasProject)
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

	t.Run("should refuse a pool name that is not a full resource name without calling Google", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := pki.CertManager(t, tn)
		conn, gcp := newGcpCasConnection(t, tn)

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
		conn, gcp := newGcpCasConnection(t, tn)
		pool := gcpCasPoolName()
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
		other := gcpCasPoolName()
		seedGcpCasPool(t, r.GCP, oauth.GCPCaPool{Name: other})

		// Action
		res := updateGcpCas(t, member(t, tn), r.ID, map[string]any{"configuration": map[string]any{"appConnectionId": r.Conn.ID, "caPoolName": other}})

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "answered: %s", apierr.Body(res.Body))
		require.Equal(t, "You are not allowed to edit on certificate-authorities", apierr.Message(res.Body))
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
		require.Equal(t, "You are not allowed to delete on certificate-authorities", apierr.Message(res.Body))
		require.Equal(t, r.Pool, readGcpCas(t, tn.Admin, r.ID)["configuration"].(map[string]any)["caPoolName"])
	})
}
