package service_test

import (
	"context"
	"net/http"
	"reflect"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const oidcIssuer = "https://token.actions.githubusercontent.com"

func oidcAttachInput(w *world) *service.OIDCAttachInput {
	return &service.OIDCAttachInput{
		IdentityID:   w.identity.ID().String(),
		DiscoveryURL: ptr(oidcIssuer), CACert: ptr("ca-pem"), BoundIssuer: ptr(oidcIssuer), BoundAudiences: ptr("infisical"),
		BoundClaims: map[string]string{"repository": "org/*"}, ClaimMetadataMapping: map[string]string{"repo": "repository"},
		BoundSubject: "repo:org/app:*",
		Policy:       service.PolicyInput{TTL: ptr(int64(3600)), MaxTTL: ptr(int64(7200)), NumUsesLimit: ptr(int64(0)), TrustedIPs: []string{"0.0.0.0/0"}},
	}
}

func (w *world) storedOIDC(t *testing.T) *models.OIDCAuth {
	t.Helper()
	found, err := w.oidc.FindByIdentityID(t.Context(), w.identity.ID().String(), pgtx.Primary)
	if err != nil {
		t.Fatalf("FindByIdentityID: %v", err)
	}
	return found
}

func (w *world) useOIDCTemplate() *service.OIDCTemplateFields {
	w.oidcTemplate = &service.OIDCTemplateFields{
		ID: uuid.New(), Name: "github", DiscoveryURL: "https://template.example.com",
		BoundIssuer: "https://template.example.com", BoundAudiences: "template-aud", CACert: "template-ca",
	}
	return w.oidcTemplate
}

// templateAttachInput leaves the provider settings to the template.
func templateAttachInput(w *world, templateID uuid.UUID) *service.OIDCAttachInput {
	in := oidcAttachInput(w)
	in.TemplateID, in.DiscoveryURL, in.CACert, in.BoundIssuer, in.BoundAudiences = &templateID, nil, nil, nil, nil
	return in
}

// assertOIDCUnchanged fails when a refused request left a different config behind.
func assertOIDCUnchanged(t *testing.T, w *world, before *models.OIDCAuth) {
	t.Helper()
	after := w.storedOIDC(t)
	if (before == nil) != (after == nil) {
		t.Fatalf("stored config: before %v, after %v", before, after)
	}
	if before != nil && !reflect.DeepEqual(before.Record(), after.Record()) {
		t.Fatalf("config changed:\n before %+v\n after  %+v", before.Record(), after.Record())
	}
}

func TestAttachOIDC(t *testing.T) {
	t.Run("a custom config is stored with its CA encrypted", func(t *testing.T) {
		w := newWorld(t)
		config, err := w.svc.AttachOIDC(t.Context(), w.actor, oidcAttachInput(w))
		if err != nil {
			t.Fatalf("AttachOIDC: %v", err)
		}
		rec := w.storedOIDC(t).Record()
		if config.CACert != "ca-pem" || string(rec.EncryptedCACertificate) != "enc:ca-pem" || rec.DiscoveryURL != oidcIssuer ||
			rec.BoundIssuer != oidcIssuer || rec.BoundAudiences != "infisical" || *rec.BoundSubject != "repo:org/app:*" ||
			rec.BoundClaims["repository"] != "org/*" || rec.ClaimMetadataMapping["repo"] != "repository" ||
			rec.TemplateID != nil || rec.Policy.TTL != 3600 {
			t.Fatalf("stored = %+v (config %+v)", rec, config)
		}
	})

	t.Run("a template supplies the provider settings", func(t *testing.T) {
		w := newWorld(t)
		template := w.useOIDCTemplate()
		config, err := w.svc.AttachOIDC(t.Context(), w.actor, templateAttachInput(w, template.ID))
		if err != nil {
			t.Fatalf("AttachOIDC: %v", err)
		}
		rec := w.storedOIDC(t).Record()
		if config.TemplateName != "github" || config.CACert != "template-ca" || rec.TemplateID == nil || *rec.TemplateID != template.ID ||
			rec.DiscoveryURL != template.DiscoveryURL || rec.BoundIssuer != template.BoundIssuer ||
			rec.BoundAudiences != "template-aud" || string(rec.EncryptedCACertificate) != "enc:template-ca" {
			t.Fatalf("stored = %+v (config %+v)", rec, config)
		}
	})

	rejections := []struct {
		name    string
		prepare func(w *world, in *service.OIDCAttachInput)
		status  int
		message string
	}{
		{name: "a template link without a subject or claim binding", status: http.StatusBadRequest, message: models.OIDCTemplateBindingRequiredMessage,
			prepare: func(w *world, in *service.OIDCAttachInput) {
				*in = *templateAttachInput(w, w.useOIDCTemplate().ID)
				in.BoundSubject, in.BoundClaims = "", map[string]string{}
			}},
		{name: "a template that does not exist", status: http.StatusNotFound, message: "OIDC auth template not found",
			prepare: func(w *world, in *service.OIDCAttachInput) { *in = *templateAttachInput(w, uuid.New()) }},
		{name: "a custom config without a discovery URL", status: http.StatusBadRequest,
			message: "OIDC discovery URL and issuer are required when not using an auth template.",
			prepare: func(_ *world, in *service.OIDCAttachInput) { in.DiscoveryURL = nil }},
		{name: "a custom config without an issuer", status: http.StatusBadRequest,
			message: "OIDC discovery URL and issuer are required when not using an auth template.",
			prepare: func(_ *world, in *service.OIDCAttachInput) { in.BoundIssuer = nil }},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			w := newWorld(t)
			in := oidcAttachInput(w)
			tc.prepare(w, in)
			_, err := w.svc.AttachOIDC(t.Context(), w.actor, in)
			assertError(t, err, tc.status, tc.message)
			assertOIDCUnchanged(t, w, nil)
		})
	}

	t.Run("the TTLs are checked before the template", func(t *testing.T) {
		w := newWorld(t)
		in := templateAttachInput(w, w.useOIDCTemplate().ID)
		in.Policy.TTL, in.Policy.MaxTTL = ptr(int64(7200)), ptr(int64(3600))
		if _, err := w.svc.AttachOIDC(t.Context(), w.actor, in); err == nil {
			t.Fatal("attached a TTL above the max TTL")
		}
		if w.oidcTemplateLoads != 0 {
			t.Fatalf("template resolved %d times", w.oidcTemplateLoads)
		}
		assertOIDCUnchanged(t, w, nil)
	})

	t.Run("an identity that already has OIDC Auth", func(t *testing.T) {
		w := newWorld(t)
		if _, err := w.svc.AttachOIDC(t.Context(), w.actor, oidcAttachInput(w)); err != nil {
			t.Fatalf("AttachOIDC: %v", err)
		}
		before := w.storedOIDC(t)
		other := oidcAttachInput(w)
		other.BoundSubject = "someone-else"
		_, err := w.svc.AttachOIDC(t.Context(), w.actor, other)
		assertError(t, err, http.StatusBadRequest, "Failed to add OIDC Auth to already configured identity")
		assertOIDCUnchanged(t, w, before)
	})
}

func TestUpdateOIDC(t *testing.T) {
	attached := func(t *testing.T, in func(w *world) *service.OIDCAttachInput) *world {
		w := newWorld(t)
		if _, err := w.svc.AttachOIDC(t.Context(), w.actor, in(w)); err != nil {
			t.Fatalf("AttachOIDC: %v", err)
		}
		return w
	}
	linked := func(t *testing.T) *world {
		return attached(t, func(w *world) *service.OIDCAttachInput { return templateAttachInput(w, w.useOIDCTemplate().ID) })
	}

	t.Run("fields left out are kept and the CA is answered decrypted", func(t *testing.T) {
		w := attached(t, oidcAttachInput)
		config, err := w.svc.UpdateOIDC(t.Context(), w.actor, &service.OIDCUpdateInput{
			IdentityID: w.identity.ID().String(), BoundSubject: ptr("repo:org/other:*"),
		})
		if err != nil {
			t.Fatalf("UpdateOIDC: %v", err)
		}
		rec := w.storedOIDC(t).Record()
		if config.CACert != "ca-pem" || *rec.BoundSubject != "repo:org/other:*" || rec.DiscoveryURL != oidcIssuer ||
			rec.BoundAudiences != "infisical" || rec.BoundClaims["repository"] != "org/*" ||
			rec.ClaimMetadataMapping["repo"] != "repository" || rec.Policy.TTL != 3600 {
			t.Fatalf("stored = %+v (config %+v)", rec, config)
		}
	})

	t.Run("a resent link names the template without resolving it again", func(t *testing.T) {
		w := linked(t)
		loads := w.oidcTemplateLoads
		config, err := w.svc.UpdateOIDC(t.Context(), w.actor, &service.OIDCUpdateInput{
			IdentityID: w.identity.ID().String(), TemplateID: &w.oidcTemplate.ID, BoundSubject: ptr("repo:org/other:*"),
		})
		if err != nil {
			t.Fatalf("UpdateOIDC: %v", err)
		}
		if config.TemplateName != "github" || w.oidcTemplateLoads != loads || config.CACert != "template-ca" {
			t.Fatalf("config = %+v, loads %d -> %d", config, loads, w.oidcTemplateLoads)
		}
	})

	t.Run("a null templateId unlinks and keeps the copied settings", func(t *testing.T) {
		w := linked(t)
		config, err := w.svc.UpdateOIDC(t.Context(), w.actor, &service.OIDCUpdateInput{
			IdentityID: w.identity.ID().String(), UnlinkTemplate: true, BoundIssuer: ptr("https://own.example.com"),
		})
		if err != nil {
			t.Fatalf("UpdateOIDC: %v", err)
		}
		rec := w.storedOIDC(t).Record()
		if rec.TemplateID != nil || config.TemplateName != "" || rec.DiscoveryURL != "https://template.example.com" ||
			rec.BoundIssuer != "https://own.example.com" || rec.BoundAudiences != "template-aud" {
			t.Fatalf("stored = %+v (config %+v)", rec, config)
		}
	})

	t.Run("linking a template onto a custom config copies its settings", func(t *testing.T) {
		w := attached(t, oidcAttachInput)
		template := w.useOIDCTemplate()
		config, err := w.svc.UpdateOIDC(t.Context(), w.actor, &service.OIDCUpdateInput{IdentityID: w.identity.ID().String(), TemplateID: &template.ID})
		if err != nil {
			t.Fatalf("UpdateOIDC: %v", err)
		}
		rec := w.storedOIDC(t).Record()
		if rec.TemplateID == nil || *rec.TemplateID != template.ID || rec.BoundIssuer != template.BoundIssuer ||
			config.CACert != "template-ca" || config.TemplateName != "github" || *rec.BoundSubject != "repo:org/app:*" {
			t.Fatalf("stored = %+v (config %+v)", rec, config)
		}
	})

	rejections := []struct {
		name    string
		world   func(t *testing.T) *world
		in      func(w *world) service.OIDCUpdateInput
		status  int
		message string
	}{
		{name: "a linked identity's provider settings without unlinking", world: linked, status: http.StatusBadRequest,
			message: "This identity's OIDC identity provider settings are managed by an auth template. Update the template to change them, or unlink the template by setting templateId to null.",
			in: func(*world) service.OIDCUpdateInput {
				return service.OIDCUpdateInput{BoundIssuer: ptr("https://own.example.com")}
			}},
		{name: "clearing a linked identity's last binding", world: linked, status: http.StatusBadRequest, message: models.OIDCTemplateBindingRequiredMessage,
			in: func(*world) service.OIDCUpdateInput {
				return service.OIDCUpdateInput{BoundSubject: ptr(""), BoundClaims: map[string]string{}}
			}},
		{name: "a link to a template that does not exist", world: func(t *testing.T) *world { return attached(t, oidcAttachInput) },
			status: http.StatusNotFound, message: "OIDC auth template not found",
			in: func(*world) service.OIDCUpdateInput { return service.OIDCUpdateInput{TemplateID: ptr(uuid.New())} }},
		{name: "an identity without OIDC Auth", world: func(t *testing.T) *world { return newWorld(t) },
			status: http.StatusBadRequest, message: "Failed to update OIDC Auth",
			in: func(*world) service.OIDCUpdateInput { return service.OIDCUpdateInput{BoundSubject: ptr("x")} }},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			w := tc.world(t)
			before := w.storedOIDC(t)
			in := tc.in(w)
			in.IdentityID = w.identity.ID().String()
			_, err := w.svc.UpdateOIDC(t.Context(), w.actor, &in)
			assertError(t, err, tc.status, tc.message)
			assertOIDCUnchanged(t, w, before)
		})
	}
}

func TestGetAndRevokeOIDC(t *testing.T) {
	t.Run("an identity without OIDC Auth", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		_, err := w.svc.GetOIDC(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have OIDC Auth attached")
		_, err = w.svc.RevokeOIDC(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have OIDC auth")
		if len(w.revocations) != 0 {
			t.Fatalf("revocations = %v", w.revocations)
		}
	})

	t.Run("get answers the CA decrypted and revoke deletes the config", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID().String()
		if _, err := w.svc.AttachOIDC(t.Context(), w.actor, oidcAttachInput(w)); err != nil {
			t.Fatalf("AttachOIDC: %v", err)
		}
		got, err := w.svc.GetOIDC(t.Context(), w.actor, id)
		if err != nil || got.CACert != "ca-pem" || got.Auth.DiscoveryURL() != oidcIssuer {
			t.Fatalf("GetOIDC = %+v, %v", got, err)
		}
		revoked, err := w.svc.RevokeOIDC(t.Context(), w.actor, id)
		if err != nil || revoked.Auth.ID() != got.Auth.ID() || revoked.CACert != "" {
			t.Fatalf("RevokeOIDC = %+v, %v", revoked, err)
		}
		if w.storedOIDC(t) != nil || len(w.revocations) != 1 {
			t.Fatalf("after revoke: stored=%v revocations=%v", w.storedOIDC(t), w.revocations)
		}
	})
}

func TestLoginOIDC(t *testing.T) {
	valid := map[string]any{"iss": oidcIssuer, "aud": []any{"api", "infisical"}, "sub": "repo:org/app:ref", "repository": "org/app"}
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
		mapping map[string]string
		claims  map[string]any
		err     error
		status  int
		message string
	}{
		{name: "a token that satisfies every binding", claims: valid},
		{name: "a token the provider refuses", status: http.StatusUnauthorized, message: "Access denied: jwt issuer invalid. expected: " + oidcIssuer,
			err: &service.JWTRefusal{ReasonCode: "jwt_verification_failed", Message: "Access denied: jwt issuer invalid. expected: " + oidcIssuer}},
		{name: "another subject", claims: with("sub", "repo:other/app:ref"), status: http.StatusForbidden, message: "Access denied: OIDC subject not allowed."},
		{name: "another audience", claims: with("aud", "api"), status: http.StatusUnauthorized, message: "Access denied: OIDC audience not allowed."},
		{name: "a missing claim", claims: with("repository", nil), status: http.StatusUnauthorized, message: "Access denied: token has no repository field"},
		{name: "another claim value", claims: with("repository", "other/app"), status: http.StatusUnauthorized, message: "Access denied: OIDC claim not allowed."},
		{name: "a mapped claim the token lacks", mapping: map[string]string{"env": "environment"}, claims: valid,
			status: http.StatusUnauthorized, message: "Access denied: token has no environment field"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := newWorld(t)
			in := oidcAttachInput(w)
			if tc.mapping != nil {
				in.ClaimMetadataMapping = tc.mapping
			}
			if _, err := w.svc.AttachOIDC(t.Context(), w.actor, in); err != nil {
				t.Fatalf("AttachOIDC: %v", err)
			}
			w.jwtClaims, w.jwtErr = tc.claims, tc.err
			got, err := w.svc.LoginOIDC(context.Background(), service.OIDCLoginInput{IdentityID: w.identity.ID().String(), JWT: "id-token"})
			if tc.message != "" {
				assertError(t, err, tc.status, tc.message)
				return
			}
			if err != nil {
				t.Fatalf("LoginOIDC: %v", err)
			}
			// The provider is asked with the decrypted CA and the bound issuer.
			want := service.OIDCVerifyInput{IdentityID: w.identity.ID().String(), DiscoveryURL: oidcIssuer, CACert: "ca-pem", BoundIssuer: oidcIssuer, Token: "id-token"}
			if w.oidcVerified != want {
				t.Fatalf("verified with %+v", w.oidcVerified)
			}
			wantAuth := map[string]any{"oidc": map[string]any{"claims": map[string]string{"repo": "org/app"}}}
			if got.AccessToken == "" || got.Claims["repository"] != "org/app" || !reflect.DeepEqual(w.verified.IdentityAuth, wantAuth) {
				t.Fatalf("login = %+v, identity auth %v", got, w.verified.IdentityAuth)
			}
		})
	}

	t.Run("an identity without OIDC Auth", func(t *testing.T) {
		w := newWorld(t)
		_, err := w.svc.LoginOIDC(context.Background(), service.OIDCLoginInput{IdentityID: w.identity.ID().String(), JWT: "id-token"})
		assertError(t, err, http.StatusNotFound, "OIDC auth method not found for identity, did you configure OIDC auth?")
	})
}
