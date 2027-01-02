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

const (
	aliCloudRole = "acs:ram::1234567890123456:role/app"
	aliCloudUser = "acs:ram::1234567890123456:user/dev"
)

func aliCloudAttachInput(w *world) *service.AliCloudAttachInput {
	return &service.AliCloudAttachInput{
		IdentityID: w.identity.ID().String(), AllowedARNs: aliCloudRole,
		Policy: service.PolicyInput{TTL: ptr(int64(3600)), MaxTTL: ptr(int64(7200)), NumUsesLimit: ptr(int64(0)), TrustedIPs: []string{"0.0.0.0/0"}},
	}
}

func (w *world) storedAliCloud(t *testing.T) *models.AliCloudAuth {
	t.Helper()
	found, err := w.aliCloud.FindByIdentityID(t.Context(), w.identity.ID().String(), pgtx.Primary)
	if err != nil {
		t.Fatalf("FindByIdentityID: %v", err)
	}
	return found
}

func TestAliCloudConfig(t *testing.T) {
	t.Run("attach, update, get and revoke", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		attached, err := w.svc.AttachAliCloud(t.Context(), w.actor, aliCloudAttachInput(w))
		if err != nil {
			t.Fatalf("AttachAliCloud: %v", err)
		}
		if rec := attached.Auth.Record(); rec.Type != "iam" || rec.AllowedARNs != aliCloudRole || rec.Policy.Period != 0 {
			t.Fatalf("attached = %+v", rec)
		}
		_, err = w.svc.AttachAliCloud(t.Context(), w.actor, aliCloudAttachInput(w))
		assertError(t, err, http.StatusBadRequest, "Failed to add Alibaba Cloud Auth to already configured identity")

		updated, err := w.svc.UpdateAliCloud(t.Context(), w.actor, &service.AliCloudUpdateInput{IdentityID: id, AllowedARNs: aliCloudUser})
		if err != nil {
			t.Fatalf("UpdateAliCloud: %v", err)
		}
		if rec := updated.Auth.Record(); rec.AllowedARNs != aliCloudUser || rec.Policy.TTL != 3600 {
			t.Fatalf("updated = %+v", rec)
		}
		if got, err := w.svc.GetAliCloud(t.Context(), w.actor, id); err != nil || got.Auth.ID() != updated.Auth.ID() {
			t.Fatalf("GetAliCloud = %+v, %v", got, err)
		}
		if _, err := w.svc.RevokeAliCloud(t.Context(), w.actor, id); err != nil {
			t.Fatalf("RevokeAliCloud: %v", err)
		}
		if w.storedAliCloud(t) != nil || len(w.revocations) != 1 || w.versionBumps != 1 || len(w.events) != 3 {
			t.Fatalf("after revoke: stored=%v revocations=%v bumps=%d events=%d", w.storedAliCloud(t), w.revocations, w.versionBumps, len(w.events))
		}
	})

	t.Run("an identity without Alibaba Cloud Auth", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		_, err := w.svc.UpdateAliCloud(t.Context(), w.actor, &service.AliCloudUpdateInput{IdentityID: id, AllowedARNs: aliCloudUser})
		assertError(t, err, http.StatusNotFound, "The identity does not have Alibaba Cloud Auth attached")
		_, err = w.svc.GetAliCloud(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have Alibaba Cloud Auth attached")
		_, err = w.svc.RevokeAliCloud(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have Alibaba Cloud auth")
		if len(w.events) != 0 || len(w.revocations) != 0 {
			t.Fatal("state changed by refused requests")
		}
	})

	t.Run("an update whose TTL exceeds the max TTL is refused and changes nothing", func(t *testing.T) {
		w := newWorld(t)
		if _, err := w.svc.AttachAliCloud(t.Context(), w.actor, aliCloudAttachInput(w)); err != nil {
			t.Fatalf("AttachAliCloud: %v", err)
		}
		before := w.storedAliCloud(t).Record()
		_, err := w.svc.UpdateAliCloud(t.Context(), w.actor, &service.AliCloudUpdateInput{
			IdentityID: w.identity.ID().String(), AllowedARNs: aliCloudUser, Policy: service.PolicyInput{TTL: ptr(int64(9000))},
		})
		if err == nil {
			t.Fatal("UpdateAliCloud accepted a TTL above the max TTL")
		}
		if got := w.storedAliCloud(t).Record(); got.Version != before.Version || got.AllowedARNs != aliCloudRole {
			t.Fatalf("config changed: %+v", got)
		}
	})
}

func TestLoginAliCloud(t *testing.T) {
	signed := service.AliCloudSignedRequest{
		Action: "GetCallerIdentity", Format: "JSON", Version: "2015-04-01", AccessKeyID: "LTAI5t", SignatureMethod: "HMAC-SHA1",
		Timestamp: "2026-01-01T00:00:00Z", SignatureVersion: "1.0", SignatureNonce: "nonce", Signature: "c2ln",
	}

	t.Run("an allowed RAM principal logs in with the request it signed", func(t *testing.T) {
		w := newWorld(t)
		in := aliCloudAttachInput(w)
		in.AllowedARNs = aliCloudUser + ", " + aliCloudRole
		if _, err := w.svc.AttachAliCloud(t.Context(), w.actor, in); err != nil {
			t.Fatalf("AttachAliCloud: %v", err)
		}
		w.aliCloudCaller = models.AliCloudCaller{ARN: aliCloudRole}
		got, err := w.svc.LoginAliCloud(context.Background(), &service.AliCloudLoginInput{IdentityID: w.identity.ID().String(), Request: signed})
		if err != nil || got.AccessToken != "token" {
			t.Fatalf("LoginAliCloud = %+v, %v", got, err)
		}
		if w.aliCloudSigned != signed {
			t.Fatalf("STS received %+v", w.aliCloudSigned)
		}
	})

	t.Run("a RAM principal off the list is refused", func(t *testing.T) {
		w := newWorld(t)
		if _, err := w.svc.AttachAliCloud(t.Context(), w.actor, aliCloudAttachInput(w)); err != nil {
			t.Fatalf("AttachAliCloud: %v", err)
		}
		w.aliCloudCaller = models.AliCloudCaller{ARN: aliCloudUser}
		_, err := w.svc.LoginAliCloud(context.Background(), &service.AliCloudLoginInput{IdentityID: w.identity.ID().String(), Request: signed})
		assertError(t, err, http.StatusUnauthorized, "Access denied: Alibaba Cloud account ARN not allowed.")
	})

	t.Run("an identity without Alibaba Cloud Auth is not found, and an STS failure passes through", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		_, err := w.svc.LoginAliCloud(context.Background(), &service.AliCloudLoginInput{IdentityID: id, Request: signed})
		assertError(t, err, http.StatusNotFound, "Alibaba Cloud auth method not found for identity, did you configure Alibaba Cloud auth?")
		if _, err := w.svc.AttachAliCloud(t.Context(), w.actor, aliCloudAttachInput(w)); err != nil {
			t.Fatalf("AttachAliCloud: %v", err)
		}
		w.aliCloudErr = errutil.InternalServer("Failed to authenticate with Alibaba Cloud")
		_, err = w.svc.LoginAliCloud(context.Background(), &service.AliCloudLoginInput{IdentityID: id, Request: signed})
		assertError(t, err, http.StatusInternalServerError, "Failed to authenticate with Alibaba Cloud")
	})
}
