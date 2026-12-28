package certificates_test

import (
	"math/big"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pki"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

func TestCertificate_Delete(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should remove the certificate from reads and keep its revoked serial on the CRL", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Revoked and deleted by the Product Admin: deleting is not an operator's to do, and
			an operator only requests revocation (TestApplicationAccess_Operator).
			Revoking a second certificate after the delete rebuilds the CRL from what is stored then.`)

		// Setup
		tn := h.NewTenant(t)
		g := pki.NewGraph(t, tn)
		issued := g.Issue(t, pki.ServerCertificate(id.Short()+".delete.test"))
		rebuild := g.Issue(t, pki.ServerCertificate(id.Short()+".delete.test"))
		pki.Revoke(t, tn.Admin, issued, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)

		// Action
		res, err := tn.Admin.API.DeleteCertificateWithResponse(t.Context(), issued.ID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting answered: %s", apierr.Body(res.Body))
		pki.Revoke(t, tn.Admin, rebuild, api.RevokeCertificateJSONBodyRevocationReasonKEYCOMPROMISE)

		// Assert
		require.Equal(t, http.StatusNotFound, readCert(t, tn.Admin, issued.ID).StatusCode())
		crl := pki.ParseCRL(t, pki.CurrentCRL(t, tn.Admin.API, g.CA))
		listed := func(cert pki.Certificate) bool {
			serial, ok := new(big.Int).SetString(cert.SerialNumber, 16)
			require.True(t, ok, "serial %q is not hex", cert.SerialNumber)
			for _, e := range crl.RevokedCertificateEntries {
				if e.SerialNumber.Cmp(serial) == 0 {
					return true
				}
			}
			return false
		}
		require.True(t, listed(rebuild), "the CRL was not rebuilt after the delete")
		require.True(t, listed(issued), "the deleted certificate's serial left the CRL")
	})

	t.Run("should record who deleted the certificate, how and when", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `Deleted by the Product Admin: deleting is not an operator's to do.`)

		// Setup
		tn := h.NewTenant(t)
		g := pki.NewGraph(t, tn)
		issued := g.Issue(t, pki.ServerCertificate(id.Short()+".delete.test"))

		// Action
		res, err := tn.Admin.API.DeleteCertificateWithResponse(t.Context(), issued.ID)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting answered: %s", apierr.Body(res.Body))

		// Assert
		read, err := tn.Admin.API.GetCertificateWithResponse(t.Context(), issued.ID, nil, includeDeleted)
		require.NoError(t, err)
		require.NotNilf(t, read.JSON200, "reading the deleted certificate returned %d: %s", read.StatusCode(), apierr.Body(read.Body))
		got := read.JSON200.Certificate
		require.NotNil(t, got.DeletedAt)
		require.WithinDuration(t, time.Now(), *got.DeletedAt, time.Minute)
		require.Equal(t, new(api.GetCertificate200JSONResponseBodyCertificateDeletedByActorTypeUser), got.DeletedByActorType)
		require.Equal(t, &tn.Admin.ID, got.DeletedByActorId)
		require.Equal(t, new(tn.Admin.Name), got.DeletedByActorName)
		require.Equal(t, new(api.GetCertificate200JSONResponseBodyCertificateDeletedViaApi), got.DeletedVia)
	})
}
