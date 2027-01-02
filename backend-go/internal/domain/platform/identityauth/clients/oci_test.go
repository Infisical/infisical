package clients

import (
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
)

type ociRoundTripper struct {
	status  int
	body    string
	request *http.Request
}

func (rt *ociRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	rt.request = req
	return &http.Response{StatusCode: rt.status, Body: io.NopCloser(strings.NewReader(rt.body)), Header: http.Header{}, Request: req}, nil
}

func TestOCIGetUser(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	date := "Thu, 01 Jan 2026 00:00:00 GMT"
	headers := service.OCISignedHeaders{Authorization: `Signature keyId="t/u/f"`, Host: "identity.us-ashburn-1.oraclecloud.com", XDate: &date}

	t.Run("the signed headers are replayed to the named host", func(t *testing.T) {
		rt := &ociRoundTripper{status: http.StatusOK, body: `{"compartmentId":"ocid1.tenancy.oc1..aaaa","name":"bob"}`}
		client := &OCIIdentity{HTTP: &http.Client{Transport: rt}, Logger: logger}
		caller, err := client.GetUser(t.Context(), "identity-1", "ocid1.user.oc1..bbbb", headers)
		if err != nil || caller.CompartmentID != "ocid1.tenancy.oc1..aaaa" || caller.Name != "bob" {
			t.Fatalf("GetUser = %+v, %v", caller, err)
		}
		req := rt.request
		if req.Method != http.MethodGet || req.URL.String() != "https://identity.us-ashburn-1.oraclecloud.com/20160918/users/ocid1.user.oc1..bbbb" ||
			req.Header.Get("Authorization") != headers.Authorization || req.Header.Get("x-date") != date || req.Header.Get("Date") != "" {
			t.Fatalf("request = %s %s %v", req.Method, req.URL, req.Header)
		}
	})

	t.Run("a request OCI refuses fails the login", func(t *testing.T) {
		rt := &ociRoundTripper{status: http.StatusUnauthorized, body: `{"code":"NotAuthenticated"}`}
		client := &OCIIdentity{HTTP: &http.Client{Transport: rt}, Logger: logger}
		_, err := client.GetUser(t.Context(), "identity-1", "ocid1.user.oc1..bbbb", headers)
		assertAPIError(t, err, http.StatusInternalServerError, "InternalServerError", "Failed to authenticate with Oracle Cloud")
	})
}
