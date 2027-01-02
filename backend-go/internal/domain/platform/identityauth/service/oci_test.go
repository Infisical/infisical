package service_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	ociTenancy = "ocid1.tenancy.oc1..aaaa"
	ociUser    = "ocid1.user.oc1..bbbb"
)

func ociAttachInput(w *world) *service.OCIAttachInput {
	return &service.OCIAttachInput{
		IdentityID: w.identity.ID().String(),
		Settings:   models.OCISettings{TenancyOCID: ociTenancy, AllowedUsernames: ptr("alice, bob")},
		Policy:     service.PolicyInput{TTL: ptr(int64(3600)), MaxTTL: ptr(int64(7200)), NumUsesLimit: ptr(int64(0)), TrustedIPs: []string{"0.0.0.0/0"}},
	}
}

func ociSignedHeaders(userOCID string) service.OCISignedHeaders {
	return service.OCISignedHeaders{
		Authorization: `Signature version="1",keyId="` + ociTenancy + "/" + userOCID + `/aa:bb",algorithm="rsa-sha256",headers="date (request-target) host",signature="c2ln"`,
		Host:          "identity.us-ashburn-1.oraclecloud.com", Date: ptr("Thu, 01 Jan 2026 00:00:00 GMT"),
	}
}

func (w *world) storedOCI(t *testing.T) *models.OCIAuth {
	t.Helper()
	found, err := w.oci.FindByIdentityID(t.Context(), w.identity.ID().String(), pgtx.Primary)
	if err != nil {
		t.Fatalf("FindByIdentityID: %v", err)
	}
	return found
}

func TestOCIConfig(t *testing.T) {
	t.Run("attach, update, get and revoke", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		attached, err := w.svc.AttachOCI(t.Context(), w.actor, ociAttachInput(w))
		if err != nil {
			t.Fatalf("AttachOCI: %v", err)
		}
		if rec := attached.Auth.Record(); rec.Type != "iam" || rec.TenancyOCID != ociTenancy || *rec.AllowedUsernames != "alice, bob" {
			t.Fatalf("attached = %+v", rec)
		}
		_, err = w.svc.AttachOCI(t.Context(), w.actor, ociAttachInput(w))
		assertError(t, err, http.StatusBadRequest, "Failed to add OCI Auth to already configured identity")

		// An update that leaves the usernames out clears them.
		updated, err := w.svc.UpdateOCI(t.Context(), w.actor, &service.OCIUpdateInput{
			IdentityID: id, Settings: models.OCISettings{TenancyOCID: "ocid1.tenancy.oc1..cccc"},
		})
		if err != nil {
			t.Fatalf("UpdateOCI: %v", err)
		}
		if rec := updated.Auth.Record(); rec.TenancyOCID != "ocid1.tenancy.oc1..cccc" || rec.AllowedUsernames != nil || rec.Policy.TTL != 3600 {
			t.Fatalf("updated = %+v", rec)
		}
		if got, err := w.svc.GetOCI(t.Context(), w.actor, id); err != nil || got.Auth.ID() != updated.Auth.ID() {
			t.Fatalf("GetOCI = %+v, %v", got, err)
		}
		if _, err := w.svc.RevokeOCI(t.Context(), w.actor, id); err != nil {
			t.Fatalf("RevokeOCI: %v", err)
		}
		if w.storedOCI(t) != nil || len(w.revocations) != 1 || w.versionBumps != 1 || len(w.events) != 3 {
			t.Fatalf("after revoke: stored=%v revocations=%v bumps=%d events=%d", w.storedOCI(t), w.revocations, w.versionBumps, len(w.events))
		}
	})

	t.Run("an identity without OCI Auth", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		_, err := w.svc.UpdateOCI(t.Context(), w.actor, &service.OCIUpdateInput{IdentityID: id, Settings: models.OCISettings{TenancyOCID: ociTenancy}})
		assertError(t, err, http.StatusNotFound, "The identity does not have OCI Auth attached")
		_, err = w.svc.GetOCI(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have OCI Auth attached")
		_, err = w.svc.RevokeOCI(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have OCI auth")
		if len(w.events) != 0 || len(w.revocations) != 0 {
			t.Fatal("state changed by refused requests")
		}
	})

	t.Run("an update whose TTL exceeds the max TTL is refused and changes nothing", func(t *testing.T) {
		w := newWorld(t)
		if _, err := w.svc.AttachOCI(t.Context(), w.actor, ociAttachInput(w)); err != nil {
			t.Fatalf("AttachOCI: %v", err)
		}
		before := w.storedOCI(t).Record()
		_, err := w.svc.UpdateOCI(t.Context(), w.actor, &service.OCIUpdateInput{
			IdentityID: w.identity.ID().String(), Settings: models.OCISettings{TenancyOCID: "ocid1.tenancy.oc1..cccc"},
			Policy: service.PolicyInput{TTL: ptr(int64(9000))},
		})
		if err == nil {
			t.Fatal("UpdateOCI accepted a TTL above the max TTL")
		}
		if got := w.storedOCI(t).Record(); got.Version != before.Version || got.TenancyOCID != ociTenancy {
			t.Fatalf("config changed: %+v", got)
		}
	})
}

func TestLoginOCI(t *testing.T) {
	cases := []struct {
		name     string
		headers  service.OCISignedHeaders
		caller   models.OCICaller
		status   int
		message  string
		replayed bool
	}{
		{"an allowed user of the tenancy logs in", ociSignedHeaders(ociUser), models.OCICaller{CompartmentID: ociTenancy, Name: "bob"}, 0, "", true},
		{"a user of another tenancy", ociSignedHeaders(ociUser), models.OCICaller{CompartmentID: "ocid1.tenancy.oc1..zzzz", Name: "bob"},
			http.StatusUnauthorized, "Access denied: OCI account isn't part of tenancy.", true},
		{"a username off the list", ociSignedHeaders(ociUser), models.OCICaller{CompartmentID: ociTenancy, Name: "mallory"},
			http.StatusUnauthorized, "Access denied: OCI account username not allowed.", true},
		{"a request signed by another user is never replayed", ociSignedHeaders("ocid1.user.oc1..other"), models.OCICaller{CompartmentID: ociTenancy, Name: "bob"},
			http.StatusUnauthorized, "Access denied: the OCI user that signed the request does not match the provided user OCID.", false},
		{"a host that is not OCI Identity is never contacted",
			service.OCISignedHeaders{Authorization: ociSignedHeaders(ociUser).Authorization, Host: "identity.us-ashburn-1.oraclecloud.com.evil.test"},
			models.OCICaller{CompartmentID: ociTenancy, Name: "bob"},
			http.StatusBadRequest, "Invalid OCI host format. Expected format: identity.<region>.oraclecloud.com", false},
		{"a signature that is not a user API key's",
			service.OCISignedHeaders{Authorization: `Signature keyId="ST$token"`, Host: "identity.us-ashburn-1.oraclecloud.com"},
			models.OCICaller{CompartmentID: ociTenancy, Name: "bob"}, http.StatusBadRequest,
			"Invalid OCI signature: the authorization header must be signed by an OCI user API key (keyId in the form <tenancy-ocid>/<user-ocid>/<fingerprint>).", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := newWorld(t)
			if _, err := w.svc.AttachOCI(t.Context(), w.actor, ociAttachInput(w)); err != nil {
				t.Fatalf("AttachOCI: %v", err)
			}
			w.ociCaller = tc.caller
			got, err := w.svc.LoginOCI(context.Background(), &service.OCILoginInput{IdentityID: w.identity.ID().String(), UserOCID: ociUser, Headers: tc.headers})
			if replayed := w.ociCalls == 1; replayed != tc.replayed {
				t.Fatalf("OCI Identity calls = %d", w.ociCalls)
			}
			if tc.message != "" {
				assertError(t, err, tc.status, tc.message)
				return
			}
			if err != nil || got.AccessToken != "token" {
				t.Fatalf("LoginOCI = %+v, %v", got, err)
			}
		})
	}

	t.Run("an identity without OCI Auth is not found", func(t *testing.T) {
		w := newWorld(t)
		_, err := w.svc.LoginOCI(context.Background(), &service.OCILoginInput{IdentityID: w.identity.ID().String(), UserOCID: ociUser, Headers: ociSignedHeaders(ociUser)})
		assertError(t, err, http.StatusNotFound, "OCI auth method not found for identity, did you configure OCI auth?")
	})
}
