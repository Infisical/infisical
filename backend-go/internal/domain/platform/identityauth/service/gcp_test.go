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

func gcpAttachInput(w *world) *service.GCPAttachInput {
	return &service.GCPAttachInput{
		IdentityID: w.identity.ID().String(),
		Settings: models.GCPSettings{
			Type: models.GCPAuthTypeGCE, AllowedServiceAccounts: ptr("app@demo.iam.gserviceaccount.com"),
			AllowedProjects: ptr("demo"), AllowedZones: ptr(""),
		},
		Policy: service.PolicyInput{TTL: ptr(int64(3600)), MaxTTL: ptr(int64(7200)), NumUsesLimit: ptr(int64(0)), TrustedIPs: []string{"0.0.0.0/0"}},
	}
}

func (w *world) storedGCP(t *testing.T) *models.GCPAuth {
	t.Helper()
	found, err := w.gcp.FindByIdentityID(t.Context(), w.identity.ID().String(), pgtx.Primary)
	if err != nil {
		t.Fatalf("FindByIdentityID: %v", err)
	}
	return found
}

func TestGCPConfig(t *testing.T) {
	t.Run("attach, update, get and revoke", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		if _, err := w.svc.AttachGCP(t.Context(), w.actor, gcpAttachInput(w)); err != nil {
			t.Fatalf("AttachGCP: %v", err)
		}
		_, err := w.svc.AttachGCP(t.Context(), w.actor, gcpAttachInput(w))
		assertError(t, err, http.StatusBadRequest, "Failed to add GCP Auth to already configured identity")

		updated, err := w.svc.UpdateGCP(t.Context(), w.actor, &service.GCPUpdateInput{
			IdentityID: id, Changes: models.GCPChanges{AllowedZones: ptr("us-central1-a")},
		})
		if err != nil || *updated.Auth.Record().AllowedZones != "us-central1-a" || *updated.Auth.Record().AllowedProjects != "demo" {
			t.Fatalf("UpdateGCP = %+v, %v", updated, err)
		}
		if got, err := w.svc.GetGCP(t.Context(), w.actor, id); err != nil || got.Auth.ID() != updated.Auth.ID() {
			t.Fatalf("GetGCP = %+v, %v", got, err)
		}
		if _, err := w.svc.RevokeGCP(t.Context(), w.actor, id); err != nil {
			t.Fatalf("RevokeGCP: %v", err)
		}
		if w.storedGCP(t) != nil || len(w.revocations) != 1 || w.versionBumps != 1 || len(w.events) != 3 {
			t.Fatalf("after revoke: stored=%v revocations=%v bumps=%d events=%d", w.storedGCP(t), w.revocations, w.versionBumps, len(w.events))
		}
	})

	t.Run("an identity without GCP Auth", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		_, err := w.svc.UpdateGCP(t.Context(), w.actor, &service.GCPUpdateInput{IdentityID: id})
		assertError(t, err, http.StatusBadRequest, "Failed to update GCP Auth")
		_, err = w.svc.GetGCP(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have GCP Auth attached")
		_, err = w.svc.RevokeGCP(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have gcp auth")
	})

	const bindingRequired = "Configure at least one allowed GCP service account, or for GCE identities an allowed project."

	t.Run("attach without a binding is refused and nothing is stored", func(t *testing.T) {
		for _, settings := range []models.GCPSettings{
			{Type: models.GCPAuthTypeGCE, AllowedZones: ptr("us-central1-a")},
			{Type: models.GCPAuthTypeIAM, AllowedProjects: ptr("demo")},
			{Type: models.GCPAuthTypeGCE, AllowedServiceAccounts: ptr(" , ")},
		} {
			w := newWorld(t)
			in := gcpAttachInput(w)
			in.Settings = settings
			_, err := w.svc.AttachGCP(t.Context(), w.actor, in)
			assertError(t, err, http.StatusBadRequest, bindingRequired)
			if w.storedGCP(t) != nil || len(w.events) != 0 {
				t.Fatal("state changed by a refused attach")
			}
		}
	})

	t.Run("an update that drops the binding answers with the binding error before the policy's and changes nothing", func(t *testing.T) {
		w := newWorld(t)
		in := gcpAttachInput(w)
		in.Settings.AllowedServiceAccounts = ptr("")
		if _, err := w.svc.AttachGCP(t.Context(), w.actor, in); err != nil {
			t.Fatalf("AttachGCP: %v", err)
		}
		before := w.storedGCP(t).Record()
		iam := models.GCPAuthTypeIAM
		_, err := w.svc.UpdateGCP(t.Context(), w.actor, &service.GCPUpdateInput{
			IdentityID: w.identity.ID().String(), Changes: models.GCPChanges{Type: &iam},
			Policy: service.PolicyInput{TTL: ptr(int64(9000))},
		})
		assertError(t, err, http.StatusBadRequest, bindingRequired)
		if got := w.storedGCP(t).Record(); got.Version != before.Version || got.Type != models.GCPAuthTypeGCE {
			t.Fatalf("config changed: %+v", got)
		}
	})
}

func TestLoginGCP(t *testing.T) {
	instance := &models.GCPComputeEngine{ProjectID: "demo", Zone: "us-central1-a"}
	cases := []struct {
		name    string
		zones   string
		caller  models.GCPCaller
		message string
	}{
		{"an allowed instance logs in", "us-central1-a", models.GCPCaller{Email: "app@demo.iam.gserviceaccount.com", ComputeEngine: instance}, ""},
		{"a token minted off an instance", "", models.GCPCaller{Email: "app@demo.iam.gserviceaccount.com"},
			"Access denied: GCP identity token is missing the Compute Engine details required to verify it."},
		{"another service account", "", models.GCPCaller{Email: "other@demo.iam.gserviceaccount.com", ComputeEngine: instance},
			"Access denied: GCP service account not allowed."},
		{"another project", "", models.GCPCaller{Email: "app@demo.iam.gserviceaccount.com", ComputeEngine: &models.GCPComputeEngine{ProjectID: "x"}},
			"Access denied: GCP project not allowed."},
		{"another zone", "europe-west1-b", models.GCPCaller{Email: "app@demo.iam.gserviceaccount.com", ComputeEngine: instance},
			"Access denied: GCP zone not allowed."},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := newWorld(t)
			in := gcpAttachInput(w)
			in.Settings.AllowedZones = &tc.zones
			if _, err := w.svc.AttachGCP(t.Context(), w.actor, in); err != nil {
				t.Fatalf("AttachGCP: %v", err)
			}
			w.gcpCaller = tc.caller
			got, err := w.svc.LoginGCP(context.Background(), service.GCPLoginInput{IdentityID: w.identity.ID().String(), JWT: "jwt"})
			if tc.message != "" {
				assertError(t, err, http.StatusUnauthorized, tc.message)
				return
			}
			if err != nil || got.AccessToken != "token" {
				t.Fatalf("LoginGCP = %+v, %v", got, err)
			}
		})
	}

	t.Run("an identity without GCP Auth is not found, and a token refusal passes through", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		_, err := w.svc.LoginGCP(context.Background(), service.GCPLoginInput{IdentityID: id})
		assertError(t, err, http.StatusNotFound, "GCP auth method not found for identity, did you configure GCP auth?")
		if _, err := w.svc.AttachGCP(t.Context(), w.actor, gcpAttachInput(w)); err != nil {
			t.Fatalf("AttachGCP: %v", err)
		}
		w.gcpErr = errutil.Unauthorized("Invalid GCP ID token")
		_, err = w.svc.LoginGCP(context.Background(), service.GCPLoginInput{IdentityID: id})
		assertError(t, err, http.StatusUnauthorized, "Invalid GCP ID token")
	})
}
