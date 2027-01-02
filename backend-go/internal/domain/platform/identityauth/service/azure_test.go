package service_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func azureAttachInput(w *world) *service.AzureAttachInput {
	return &service.AzureAttachInput{
		IdentityID: w.identity.ID().String(),
		Settings: models.AzureSettings{
			TenantID: "tenant-1", Resource: "https://management.azure.com/", AllowedServicePrincipalIDs: "principal-1, principal-2",
		},
		Policy: service.PolicyInput{TTL: ptr(int64(3600)), MaxTTL: ptr(int64(7200)), NumUsesLimit: ptr(int64(0)), TrustedIPs: []string{"0.0.0.0/0"}},
	}
}

func (w *world) storedAzure(t *testing.T) *models.AzureAuth {
	t.Helper()
	found, err := w.azure.FindByIdentityID(t.Context(), w.identity.ID().String(), pgtx.Primary)
	if err != nil {
		t.Fatalf("FindByIdentityID: %v", err)
	}
	return found
}

func TestAzureConfig(t *testing.T) {
	t.Run("attach, update, get and revoke", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		if _, err := w.svc.AttachAzure(t.Context(), w.actor, azureAttachInput(w)); err != nil {
			t.Fatalf("AttachAzure: %v", err)
		}
		_, err := w.svc.AttachAzure(t.Context(), w.actor, azureAttachInput(w))
		assertError(t, err, http.StatusBadRequest, "Failed to add Azure Auth to already configured identity")

		updated, err := w.svc.UpdateAzure(t.Context(), w.actor, &service.AzureUpdateInput{
			IdentityID: id, Changes: models.AzureChanges{TenantID: ptr("tenant-2")},
		})
		if err != nil {
			t.Fatalf("UpdateAzure: %v", err)
		}
		if rec := updated.Auth.Record(); rec.TenantID != "tenant-2" || rec.Resource != "https://management.azure.com/" ||
			rec.AllowedServicePrincipalIDs != "principal-1, principal-2" || rec.Policy.TTL != 3600 {
			t.Fatalf("updated = %+v", rec)
		}
		if got, err := w.svc.GetAzure(t.Context(), w.actor, id); err != nil || got.Auth.ID() != updated.Auth.ID() {
			t.Fatalf("GetAzure = %+v, %v", got, err)
		}
		if _, err := w.svc.RevokeAzure(t.Context(), w.actor, id); err != nil {
			t.Fatalf("RevokeAzure: %v", err)
		}
		if w.storedAzure(t) != nil || len(w.revocations) != 1 || w.versionBumps != 1 || len(w.events) != 3 {
			t.Fatalf("after revoke: stored=%v revocations=%v bumps=%d events=%d", w.storedAzure(t), w.revocations, w.versionBumps, len(w.events))
		}
	})

	t.Run("an identity without Azure Auth", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		_, err := w.svc.UpdateAzure(t.Context(), w.actor, &service.AzureUpdateInput{IdentityID: id})
		assertError(t, err, http.StatusBadRequest, "Failed to update Azure Auth")
		_, err = w.svc.GetAzure(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have Azure Auth attached")
		_, err = w.svc.RevokeAzure(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have azure auth")
		if len(w.events) != 0 || len(w.revocations) != 0 {
			t.Fatal("state changed by refused requests")
		}
	})

	t.Run("an update whose TTL exceeds the max TTL is refused and changes nothing", func(t *testing.T) {
		w := newWorld(t)
		if _, err := w.svc.AttachAzure(t.Context(), w.actor, azureAttachInput(w)); err != nil {
			t.Fatalf("AttachAzure: %v", err)
		}
		before := w.storedAzure(t).Record()
		_, err := w.svc.UpdateAzure(t.Context(), w.actor, &service.AzureUpdateInput{
			IdentityID: w.identity.ID().String(), Changes: models.AzureChanges{TenantID: ptr("tenant-2")},
			Policy: service.PolicyInput{TTL: ptr(int64(9000))},
		})
		if err == nil {
			t.Fatal("UpdateAzure accepted a TTL above the max TTL")
		}
		if got := w.storedAzure(t).Record(); got.Version != before.Version || got.TenantID != "tenant-1" {
			t.Fatalf("config changed: %+v", got)
		}
	})
}

func TestLoginAzure(t *testing.T) {
	cases := []struct {
		name    string
		allowed string
		caller  models.AzureCaller
		message string
	}{
		{"an allowed service principal logs in", "principal-1, principal-2", models.AzureCaller{TenantID: "tenant-1", ObjectID: "principal-2"}, ""},
		{"any service principal of the tenant logs in when the list is empty", "", models.AzureCaller{TenantID: "tenant-1", ObjectID: "principal-9"}, ""},
		{"another tenant", "", models.AzureCaller{TenantID: "tenant-2", ObjectID: "principal-1"}, "Tenant ID mismatch"},
		{"a service principal off the list", "principal-1", models.AzureCaller{TenantID: "tenant-1", ObjectID: "principal-9"},
			"Service principal 'principal-9' not allowed"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := newWorld(t)
			in := azureAttachInput(w)
			in.Settings.AllowedServicePrincipalIDs = tc.allowed
			if _, err := w.svc.AttachAzure(t.Context(), w.actor, in); err != nil {
				t.Fatalf("AttachAzure: %v", err)
			}
			w.azureCaller = tc.caller
			got, err := w.svc.LoginAzure(context.Background(), service.AzureLoginInput{IdentityID: w.identity.ID().String(), JWT: "jwt"})
			if tc.message != "" {
				assertError(t, err, http.StatusUnauthorized, tc.message)
				return
			}
			if err != nil || got.AccessToken != "token" {
				t.Fatalf("LoginAzure = %+v, %v", got, err)
			}
		})
	}

	t.Run("an identity without Azure Auth is not found, and a token refusal passes through", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		_, err := w.svc.LoginAzure(context.Background(), service.AzureLoginInput{IdentityID: id})
		assertError(t, err, http.StatusNotFound, "Azure auth method not found for identity, did you configure Azure Auth?")
		if _, err := w.svc.AttachAzure(t.Context(), w.actor, azureAttachInput(w)); err != nil {
			t.Fatalf("AttachAzure: %v", err)
		}
		w.azureErr = errutil.Unauthorized("Invalid signing key")
		_, err = w.svc.LoginAzure(context.Background(), service.AzureLoginInput{IdentityID: id})
		assertError(t, err, http.StatusUnauthorized, "Invalid signing key")
	})
}
