package service

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type ociTestPlan bool

func (p ociTestPlan) HasEnterpriseAppConnections(context.Context, uuid.UUID) (bool, error) {
	return bool(p), nil
}

func TestOCILookups_SignedRequests(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	der, err := x509.MarshalPKCS8PrivateKey(key)
	require.NoError(t, err)
	credentials := map[string]any{
		"tenancyOcid": "ocid1.tenancy.oc1..test", "userOcid": "ocid1.user.oc1..test", "region": "us-ashburn-1",
		"fingerprint": "00:01", "privateKey": string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})),
	}
	const tenancy = "ocid1.tenancy.oc1..test"
	lookups, connector := newFixedHostTestLookups(t, models.AppOCI, func(w http.ResponseWriter, req *http.Request) {
		assert.Equal(t, http.MethodGet, req.Method)
		stamp := req.Header.Get("X-Date")
		_, stampErr := http.ParseTime(stamp)
		assert.NoError(t, stampErr)
		const authPrefix = `Signature version="1",keyId="ocid1.tenancy.oc1..test/ocid1.user.oc1..test/00:01",algorithm="rsa-sha256",headers="x-date (request-target) host",signature="`
		header := req.Header.Get("Authorization")
		assert.True(t, strings.HasPrefix(header, authPrefix))
		signature, decodeErr := base64.StdEncoding.DecodeString(strings.TrimSuffix(strings.TrimPrefix(header, authPrefix), `"`))
		assert.NoError(t, decodeErr)
		payload := fmt.Sprintf("x-date: %s\n(request-target): get %s\nhost: %s", stamp, req.RequestURI, req.Host)
		digest := sha256.Sum256([]byte(payload))
		assert.NoError(t, rsa.VerifyPKCS1v15(&key.PublicKey, crypto.SHA256, digest[:], signature))

		query := req.URL.Query()
		switch req.URL.Path {
		case "/20160918/tenancies/" + tenancy:
			assert.Equal(t, "identity.us-ashburn-1.oci.oraclecloud.com", req.Host)
			_, _ = w.Write([]byte(`{"id":"ignored","name":"Tenant"}`))
		case "/20160918/compartments":
			assert.Equal(t, "identity.us-ashburn-1.oci.oraclecloud.com", req.Host)
			assert.Equal(t, tenancy, query.Get("compartmentId"))
			assert.Equal(t, "true", query.Get("compartmentIdInSubtree"))
			assert.Equal(t, "ANY", query.Get("accessLevel"))
			assert.Equal(t, "ACTIVE", query.Get("lifecycleState"))
			w.Header().Set("opc-next-page", "ignored-like-typescript")
			_, _ = w.Write([]byte(`[{"id":"visible","name":"Visible"},{"id":"hidden","name":"Hidden"}]`))
		case "/20180608/vaults":
			assert.Equal(t, "kms.us-ashburn-1.oraclecloud.com", req.Host)
			if query.Get("limit") == "1" {
				switch query.Get("compartmentId") {
				case tenancy, "visible":
					_, _ = w.Write([]byte(`[]`))
				case "hidden":
					w.WriteHeader(http.StatusForbidden)
				default:
					t.Error("unexpected compartment probe")
				}
				return
			}
			assert.Equal(t, "visible + &", query.Get("compartmentId"))
			_, _ = w.Write([]byte(`[{"id":"vault","displayName":"Vault","lifecycleState":"ACTIVE"},{"id":"deleted","lifecycleState":"DELETED"}]`))
		case "/20180608/vaults/vault":
			assert.Equal(t, "kms.us-ashburn-1.oraclecloud.com", req.Host)
			_, _ = w.Write([]byte(`{"managementEndpoint":"https://vault-management.example"}`))
		case "/20180608/keys":
			assert.Equal(t, "vault-management.example", req.Host)
			assert.Equal(t, "visible + &", query.Get("compartmentId"))
			_, _ = w.Write([]byte(`[{"id":"key","displayName":"Key","lifecycleState":"ENABLED"},{"id":"disabled","lifecycleState":"DISABLED"}]`))
		default:
			t.Errorf("unexpected upstream request %s", req.RequestURI)
			w.WriteHeader(http.StatusNotFound)
		}
	}, credentials)
	lookups.deps.Plan = ociTestPlan(true)
	ctx, actor, id := t.Context(), &auth.Identity{}, connector.connection.ID
	compartments, err := lookups.ListOCICompartments(ctx, actor, id)
	require.NoError(t, err)
	require.Equal(t, []OCICompartment{{ID: tenancy, Name: "Tenant (root)"}, {ID: "visible", Name: "Visible"}}, compartments)
	vaults, err := lookups.ListOCIVaults(ctx, actor, id, "visible + &")
	require.NoError(t, err)
	require.Equal(t, []OCIResource{{ID: "vault", DisplayName: "Vault"}}, vaults)
	keys, err := lookups.ListOCIVaultKeys(ctx, actor, id, "visible + &", "vault")
	require.NoError(t, err)
	require.Equal(t, []OCIResource{{ID: "key", DisplayName: "Key"}}, keys)
}

func TestOCILookups_ErrorsRespectOperationOrder(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	lookups, connector := newFixedHostTestLookups(t, models.AppOCI, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}, map[string]any{
		"region":     "us-gov-ashburn-1",
		"privateKey": string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})),
	})
	ctx, actor, id := t.Context(), &auth.Identity{}, connector.connection.ID
	lookups.deps.Plan = ociTestPlan(false)
	_, err = lookups.ListOCICompartments(ctx, actor, id)
	requireBadRequest(t, err, "Failed to use app connection due to plan restriction. Upgrade plan to access enterprise app connections.")
	require.Empty(t, connector.allowed)

	lookups.deps.Plan = ociTestPlan(true)
	connector.err = errutil.Forbidden("permission denied")
	_, err = lookups.ListOCIVaults(ctx, actor, id, "compartment")
	require.ErrorIs(t, err, connector.err)
	require.Equal(t, []models.App{models.AppOCI}, connector.allowed)

	connector.err = nil
	compartments, err := lookups.ListOCICompartments(ctx, actor, id)
	require.NoError(t, err)
	require.Equal(t, []OCICompartment{}, compartments)
	vaults, err := lookups.ListOCIVaults(ctx, actor, id, "compartment")
	require.NoError(t, err)
	require.Equal(t, []OCIResource{}, vaults)
	keys, err := lookups.ListOCIVaultKeys(ctx, actor, id, "compartment", "vault")
	require.NoError(t, err)
	require.Equal(t, []OCIResource{}, keys)
	require.Empty(t, connector.saved)
}
