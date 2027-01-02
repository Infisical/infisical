package service_test

import (
	"context"
	"net/http"
	"reflect"
	"testing"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func jwtAttachInput(w *world) *service.JWTAttachInput {
	return &service.JWTAttachInput{
		IdentityID: w.identity.ID().String(),
		Settings: service.JWTSettingsInput{
			ConfigurationType: "static", PublicKeys: []string{"key-one", "key-two"}, JWKSCACert: "",
			BoundIssuer: "https://issuer.example.com", BoundAudiences: "infisical", BoundSubject: "svc",
			BoundClaims: map[string]string{"groups": "devs"},
		},
		Policy: service.PolicyInput{TTL: ptr(int64(3600)), MaxTTL: ptr(int64(7200)), NumUsesLimit: ptr(int64(0)), TrustedIPs: []string{"0.0.0.0/0"}},
	}
}

func (w *world) storedJWT(t *testing.T) *models.JWTAuth {
	t.Helper()
	found, err := w.jwt.FindByIdentityID(t.Context(), w.identity.ID().String(), pgtx.Primary)
	if err != nil {
		t.Fatalf("FindByIdentityID: %v", err)
	}
	return found
}

func TestJWTConfig(t *testing.T) {
	t.Run("attach, update, get and revoke", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		attached, err := w.svc.AttachJWT(t.Context(), w.actor, jwtAttachInput(w))
		if err != nil {
			t.Fatalf("AttachJWT: %v", err)
		}
		if !reflect.DeepEqual(attached.PublicKeys, []string{"key-one", "key-two"}) || attached.JWKSCACert != "" {
			t.Fatalf("attached = %+v", attached)
		}
		// The keys are stored encrypted, as one comma separated list.
		if rec := w.storedJWT(t).Record(); string(rec.EncryptedPublicKeys) != "enc:key-one,key-two" || string(rec.EncryptedJWKSCACert) != "enc:" {
			t.Fatalf("stored = %q, %q", rec.EncryptedPublicKeys, rec.EncryptedJWKSCACert)
		}
		_, err = w.svc.AttachJWT(t.Context(), w.actor, jwtAttachInput(w))
		assertError(t, err, http.StatusBadRequest, "Failed to add JWT Auth to already configured identity")

		updated, err := w.svc.UpdateJWT(t.Context(), w.actor, &service.JWTUpdateInput{
			IdentityID: id, ConfigurationType: ptr("jwks"), JWKSURL: ptr("https://issuer.example.com/jwks"),
			JWKSCACert: ptr("ca-pem"), PublicKeys: []string{}, BoundSubject: ptr("other"),
		})
		if err != nil {
			t.Fatalf("UpdateJWT: %v", err)
		}
		rec := updated.Auth.Record()
		if !updated.Auth.IsJWKS() || updated.JWKSCACert != "ca-pem" || rec.BoundSubject != "other" ||
			rec.BoundIssuer != "https://issuer.example.com" || rec.BoundClaims["groups"] != "devs" || rec.Policy.TTL != 3600 {
			t.Fatalf("updated = %+v, %+v", updated, rec)
		}

		got, err := w.svc.GetJWT(t.Context(), w.actor, id)
		if err != nil || got.JWKSCACert != "ca-pem" || got.Auth.JWKSURL() != "https://issuer.example.com/jwks" {
			t.Fatalf("GetJWT = %+v, %v", got, err)
		}

		revoked, err := w.svc.RevokeJWT(t.Context(), w.actor, id)
		if err != nil || revoked.Auth.ID() != rec.ID {
			t.Fatalf("RevokeJWT = %+v, %v", revoked, err)
		}
		if w.storedJWT(t) != nil || len(w.revocations) != 1 {
			t.Fatalf("after revoke: stored=%v revocations=%v", w.storedJWT(t), w.revocations)
		}
	})

	t.Run("an identity without JWT Auth", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		_, err := w.svc.UpdateJWT(t.Context(), w.actor, &service.JWTUpdateInput{IdentityID: id, BoundSubject: ptr("other")})
		assertError(t, err, http.StatusBadRequest, "Failed to update JWT Auth")
		_, err = w.svc.GetJWT(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have JWT Auth attached")
		_, err = w.svc.RevokeJWT(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have JWT auth")
		if len(w.events) != 0 || len(w.revocations) != 0 {
			t.Fatal("state changed by refused requests")
		}
	})

	t.Run("an update whose TTL exceeds the max TTL is refused and changes nothing", func(t *testing.T) {
		w := newWorld(t)
		if _, err := w.svc.AttachJWT(t.Context(), w.actor, jwtAttachInput(w)); err != nil {
			t.Fatalf("AttachJWT: %v", err)
		}
		before := w.storedJWT(t).Record()
		_, err := w.svc.UpdateJWT(t.Context(), w.actor, &service.JWTUpdateInput{
			IdentityID: w.identity.ID().String(), BoundSubject: ptr("other"), PublicKeys: []string{"rotated"},
			Policy: service.PolicyInput{TTL: ptr(int64(9000))},
		})
		if err == nil {
			t.Fatal("UpdateJWT accepted a TTL above the max TTL")
		}
		if got := w.storedJWT(t).Record(); !reflect.DeepEqual(got, before) {
			t.Fatalf("config changed: %+v", got)
		}
	})
}

func TestLoginJWT(t *testing.T) {
	valid := map[string]any{"iss": "https://issuer.example.com", "aud": []any{"api", "infisical"}, "sub": "svc", "groups": []any{"ops", "devs"}}
	with := func(key string, value any) map[string]any {
		claims := map[string]any{}
		for k, v := range valid {
			claims[k] = v
		}
		claims[key] = value
		return claims
	}
	cases := []struct {
		name    string
		claims  map[string]any
		err     error
		status  int
		message string
	}{
		{name: "a token that satisfies every binding", claims: valid},
		{name: "a token the signature check refuses", err: &service.JWTRefusal{ReasonCode: "jwt_verification_failed", Message: "Access denied: invalid signature"},
			status: http.StatusUnauthorized, message: "Access denied: invalid signature"},
		{name: "another issuer", claims: with("iss", "https://other"), status: http.StatusForbidden, message: "Access denied: issuer mismatch"},
		{name: "another subject", claims: with("sub", "other"), status: http.StatusForbidden, message: "Access denied: subject not allowed"},
		{name: "another audience", claims: with("aud", "api"), status: http.StatusUnauthorized, message: "Access denied: token audience not allowed"},
		{name: "a missing claim", claims: with("groups", nil), status: http.StatusUnauthorized, message: "Access denied: token has no groups field"},
		{name: "another claim value", claims: with("groups", "ops"), status: http.StatusUnauthorized, message: "Access denied: claim mismatch for field groups"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := newWorld(t)
			if _, err := w.svc.AttachJWT(t.Context(), w.actor, jwtAttachInput(w)); err != nil {
				t.Fatalf("AttachJWT: %v", err)
			}
			w.jwtClaims, w.jwtErr = tc.claims, tc.err
			got, err := w.svc.LoginJWT(context.Background(), service.JWTLoginInput{IdentityID: w.identity.ID().String(), JWT: "token"})
			if tc.message != "" {
				assertError(t, err, tc.status, tc.message)
				return
			}
			if err != nil || got.AccessToken != "token" {
				t.Fatalf("LoginJWT = %+v, %v", got, err)
			}
		})
	}

	t.Run("an identity without JWT Auth is not found", func(t *testing.T) {
		w := newWorld(t)
		_, err := w.svc.LoginJWT(context.Background(), service.JWTLoginInput{IdentityID: w.identity.ID().String(), JWT: "token"})
		assertError(t, err, http.StatusNotFound, "JWT auth method not found for identity, did you configure JWT auth?")
	})
}
