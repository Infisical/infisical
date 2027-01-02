package service_test

import (
	"context"
	"net/http"
	"reflect"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	k8s "github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const kubernetesHost = "https://k8s.example.com:6443"

// kubernetesAPI records every call as "<what> <target name>" in w.k8sCalls.
type kubernetesAPI struct{ w *world }

func (k kubernetesAPI) DirectTarget(host, _ string, _ bool) k8s.Target {
	return k8s.Target{Name: "direct " + host}
}

func (k kubernetesAPI) ValidateHostConnectivity(_ context.Context, target k8s.Target, _ bool) error {
	k.w.k8sCalls = append(k.w.k8sCalls, "connectivity "+target.Name)
	return k.w.k8sProbeErr
}

func (k kubernetesAPI) ValidateTokenReviewerPermissions(_ context.Context, target k8s.Target, _ string, _ bool) error {
	k.w.k8sCalls = append(k.w.k8sCalls, "reviewer "+target.Name)
	return k.w.k8sProbeErr
}

func (k kubernetesAPI) Review(_ context.Context, in *service.KubernetesReviewRequest) (*service.KubernetesReview, error) {
	k.w.k8sCalls = append(k.w.k8sCalls, "review "+in.Target.Name)
	k.w.k8sReviewed = *in
	return k.w.k8sReview, k.w.k8sReviewErr
}

// kubernetesGateways lets every gateway and pool be attached; a pool's healthy gateway is w.k8sHealthy.
type kubernetesGateways struct{ w *world }

func (g kubernetesGateways) AssertGatewayAttachable(_ context.Context, _ *auth.Identity, id uuid.UUID, _ service.KubernetesGatewayAttach) error {
	g.w.k8sCalls = append(g.w.k8sCalls, "attach gateway "+id.String())
	return nil
}

func (g kubernetesGateways) AssertPoolAttachable(_ context.Context, _ *auth.Identity, id uuid.UUID, _ service.KubernetesGatewayAttach) error {
	g.w.k8sCalls = append(g.w.k8sCalls, "attach pool "+id.String())
	return nil
}

func (g kubernetesGateways) PickHealthyGateway(context.Context, uuid.UUID) (uuid.UUID, error) {
	if g.w.k8sHealthy == uuid.Nil {
		return uuid.Nil, errutil.BadRequest("No healthy gateways available in the pool")
	}
	return g.w.k8sHealthy, nil
}

func (g kubernetesGateways) Target(route service.KubernetesGatewayRoute) k8s.Target {
	g.w.k8sRoute = route
	name := "gateway"
	if route.GatewayID != nil {
		name += " " + route.GatewayID.String()
	} else if route.GatewayPoolID != nil {
		name = "pool " + route.GatewayPoolID.String()
	}
	return k8s.Target{Name: name}
}

// kubernetesTemplates knows one template, w.k8sTemplate.
type kubernetesTemplates struct{ w *world }

func (t kubernetesTemplates) ResolveForLink(_ context.Context, _ *auth.Identity, _ string, templateID uuid.UUID) (*service.KubernetesTemplate, error) {
	if t.w.k8sTemplate == nil || t.w.k8sTemplate.ID != templateID {
		return nil, errutil.NotFound("Kubernetes auth template not found")
	}
	t.w.templateRead(templateID, t.w.k8sTemplate.UpdatedAt)
	return t.w.k8sTemplate, nil
}

func (t kubernetesTemplates) AssertDirectHostAllowed(context.Context, string) error { return nil }

func kubernetesAttachInput(w *world) *service.KubernetesAttachInput {
	return &service.KubernetesAttachInput{
		IdentityID: w.identity.ID(), KubernetesHost: ptr(kubernetesHost), CACert: ptr("ca-pem"),
		TokenReviewerJWT: ptr("reviewer-jwt"), AllowedNamespaces: "default", AllowedNames: "app", AllowedAudience: ptr("infisical"),
		Policy: service.PolicyInput{TTL: ptr(int64(3600)), MaxTTL: ptr(int64(7200)), NumUsesLimit: ptr(int64(0)), TrustedIPs: []string{"0.0.0.0/0"}},
	}
}

func (w *world) storedKubernetes(t *testing.T) *models.KubernetesAuth {
	t.Helper()
	found, err := w.kubernetes.FindByIdentityID(t.Context(), w.identity.ID(), pgtx.Primary)
	if err != nil {
		t.Fatalf("FindByIdentityID: %v", err)
	}
	return found
}

// attachKubernetes attaches in and forgets the calls the attach made.
func (w *world) attachKubernetes(t *testing.T, in *service.KubernetesAttachInput) *models.KubernetesAuth {
	t.Helper()
	if _, err := w.svc.AttachKubernetes(t.Context(), w.actor, in); err != nil {
		t.Fatalf("AttachKubernetes: %v", err)
	}
	w.k8sCalls = nil
	return w.storedKubernetes(t)
}

// assertKubernetesUnchanged fails when a refused request left a different config behind.
func assertKubernetesUnchanged(t *testing.T, w *world, before *models.KubernetesAuth) {
	t.Helper()
	after := w.storedKubernetes(t)
	if (before == nil) != (after == nil) {
		t.Fatalf("stored config: before %v, after %v", before, after)
	}
	if before != nil && !reflect.DeepEqual(before.Record(), after.Record()) {
		t.Fatalf("config changed:\n before %+v\n after  %+v", before.Record(), after.Record())
	}
}

func assertCalls(t *testing.T, w *world, want ...string) {
	t.Helper()
	if !reflect.DeepEqual(w.k8sCalls, want) && (len(w.k8sCalls) != 0 || len(want) != 0) {
		t.Fatalf("calls = %q, want %q", w.k8sCalls, want)
	}
}

func TestAttachKubernetes(t *testing.T) {
	t.Run("an API-mode config is probed directly and stored encrypted", func(t *testing.T) {
		w := newWorld(t)
		config, err := w.svc.AttachKubernetes(t.Context(), w.actor, kubernetesAttachInput(w))
		if err != nil {
			t.Fatalf("AttachKubernetes: %v", err)
		}
		assertCalls(t, w, "connectivity direct "+kubernetesHost, "reviewer direct "+kubernetesHost)
		rec := w.storedKubernetes(t).Record()
		if config.CACert != "ca-pem" || string(rec.EncryptedCACertificate) != "enc:ca-pem" || string(rec.EncryptedTokenReviewerJWT) != "enc:reviewer-jwt" ||
			rec.TokenReviewMode != "api" || *rec.KubernetesHost != kubernetesHost || !rec.VerifyTLSCertificate || rec.AllowedAudience != "infisical" ||
			rec.GatewayID != nil || rec.GatewayPoolID != nil || rec.TemplateID != nil || rec.ReviewerJWTFromTemplate || rec.Policy.TTL != 3600 {
			t.Fatalf("stored = %+v (config %+v)", rec, config)
		}
	})

	t.Run("without a CA, verification is off and no reviewer means no reviewer probe", func(t *testing.T) {
		w := newWorld(t)
		in := kubernetesAttachInput(w)
		in.CACert, in.TokenReviewerJWT = nil, nil
		rec := w.attachKubernetesKeepingCalls(t, in).Record()
		assertCalls(t, w, "connectivity direct "+kubernetesHost)
		if rec.VerifyTLSCertificate || rec.EncryptedCACertificate != nil || rec.EncryptedTokenReviewerJWT != nil {
			t.Fatalf("stored = %+v", rec)
		}
	})

	t.Run("gateway mode probes the gateway's own service account", func(t *testing.T) {
		w := newWorld(t)
		gatewayID := uuid.New()
		in := kubernetesAttachInput(w)
		in.KubernetesHost, in.CACert, in.TokenReviewerJWT, in.TokenReviewMode, in.GatewayID = nil, nil, nil, ptr("gateway"), &gatewayID
		rec := w.attachKubernetesKeepingCalls(t, in).Record()
		assertCalls(t, w, "attach gateway "+gatewayID.String(), "connectivity gateway "+gatewayID.String(), "reviewer gateway "+gatewayID.String())
		if rec.TokenReviewMode != "gateway" || rec.GatewayID == nil || *rec.GatewayID != gatewayID || rec.KubernetesHost != nil {
			t.Fatalf("stored = %+v", rec)
		}
	})

	t.Run("an API-mode config behind a pool is probed through a healthy member", func(t *testing.T) {
		w := newWorld(t)
		poolID := uuid.New()
		w.k8sHealthy = uuid.New()
		in := kubernetesAttachInput(w)
		in.GatewayPoolID = &poolID
		rec := w.attachKubernetesKeepingCalls(t, in).Record()
		assertCalls(t, w, "attach pool "+poolID.String(), "connectivity gateway "+w.k8sHealthy.String(), "reviewer gateway "+w.k8sHealthy.String())
		if w.k8sRoute.TargetHost != "k8s.example.com" || w.k8sRoute.TargetPort != 6443 || w.k8sRoute.CACert != "ca-pem" || !w.k8sRoute.VerifyTLSCertificate {
			t.Fatalf("route = %+v", w.k8sRoute)
		}
		if rec.GatewayPoolID == nil || *rec.GatewayPoolID != poolID || rec.GatewayID != nil {
			t.Fatalf("stored = %+v", rec)
		}
	})

	t.Run("a template supplies the connection and marks its reviewer JWT", func(t *testing.T) {
		w := newWorld(t)
		w.k8sTemplate = &service.KubernetesTemplate{
			ID: uuid.New(), Name: "prod", TokenReviewMode: "api", KubernetesHost: "https://template.example.com",
			CACert: "template-ca", TokenReviewerJWT: "template-jwt", AllowedAudience: "template-aud",
		}
		in := kubernetesAttachInput(w)
		in.TemplateID, in.KubernetesHost, in.CACert, in.TokenReviewerJWT, in.AllowedAudience = &w.k8sTemplate.ID, nil, nil, nil, nil
		rec := w.attachKubernetesKeepingCalls(t, in).Record()
		if rec.TemplateID == nil || *rec.TemplateID != w.k8sTemplate.ID || *rec.KubernetesHost != "https://template.example.com" ||
			string(rec.EncryptedCACertificate) != "enc:template-ca" || string(rec.EncryptedTokenReviewerJWT) != "enc:template-jwt" ||
			!rec.ReviewerJWTFromTemplate || !rec.VerifyTLSCertificate || rec.AllowedAudience != "template-aud" {
			t.Fatalf("stored = %+v", rec)
		}
	})

	retired := uuid.New()
	rejections := []struct {
		name    string
		prepare func(w *world, in *service.KubernetesAttachInput)
		status  int
		message string
	}{
		{"API mode without a host", func(_ *world, in *service.KubernetesAttachInput) { in.KubernetesHost = nil },
			http.StatusBadRequest, models.KubernetesHostRequiredMessage},
		{"a CA with verification turned off", func(_ *world, in *service.KubernetesAttachInput) { in.VerifyTLSCertificate = ptr(false) },
			http.StatusBadRequest, models.KubernetesTLSConflictMessage},
		{"an unreachable host", func(w *world, _ *service.KubernetesAttachInput) { w.k8sProbeErr = errutil.BadRequest("unreachable") },
			http.StatusBadRequest, "unreachable"},
		{"a pool with no healthy gateway", func(_ *world, in *service.KubernetesAttachInput) { in.GatewayPoolID = ptr(uuid.New()) },
			http.StatusBadRequest, "No healthy gateways available in the pool"},
		{"an unknown template", func(_ *world, in *service.KubernetesAttachInput) { in.TemplateID = ptr(uuid.New()) },
			http.StatusNotFound, "Kubernetes auth template not found"},
		{"a template pinned to a retired gateway", func(w *world, in *service.KubernetesAttachInput) {
			w.k8sTemplate = &service.KubernetesTemplate{ID: uuid.New(), Name: "old", TokenReviewMode: "gateway", RetiredGatewayID: &retired}
			in.TemplateID = &w.k8sTemplate.ID
		}, http.StatusBadRequest, "Auth template 'old' is attached to a gateway created on the legacy gateway system, which is no longer supported. Deploy a new gateway under Organization Settings > Networking and select it, or remove the gateway to connect directly."},
		{"a template whose gateway was deleted", func(w *world, in *service.KubernetesAttachInput) {
			w.k8sTemplate = &service.KubernetesTemplate{ID: uuid.New(), Name: "gone", TokenReviewMode: "gateway"}
			in.TemplateID = &w.k8sTemplate.ID
		}, http.StatusBadRequest, "Cannot use auth template 'gone': " + models.KubernetesGatewayRequiredMessage + ". The template's gateway or gateway pool may have been deleted; update the template's connection settings and try again."},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			w := newWorld(t)
			in := kubernetesAttachInput(w)
			tc.prepare(w, in)
			_, err := w.svc.AttachKubernetes(t.Context(), w.actor, in)
			assertError(t, err, tc.status, tc.message)
			assertKubernetesUnchanged(t, w, nil)
		})
	}

	t.Run("an identity that already has Kubernetes Auth", func(t *testing.T) {
		w := newWorld(t)
		before := w.attachKubernetes(t, kubernetesAttachInput(w))
		_, err := w.svc.AttachKubernetes(t.Context(), w.actor, kubernetesAttachInput(w))
		assertError(t, err, http.StatusBadRequest, "Failed to add Kubernetes Auth to already configured identity")
		assertKubernetesUnchanged(t, w, before)
		assertCalls(t, w)
	})
}

func (w *world) attachKubernetesKeepingCalls(t *testing.T, in *service.KubernetesAttachInput) *models.KubernetesAuth {
	t.Helper()
	if _, err := w.svc.AttachKubernetes(t.Context(), w.actor, in); err != nil {
		t.Fatalf("AttachKubernetes: %v", err)
	}
	return w.storedKubernetes(t)
}

func TestUpdateKubernetes(t *testing.T) {
	update := func(w *world) *service.KubernetesUpdateInput {
		return &service.KubernetesUpdateInput{IdentityID: w.identity.ID()}
	}

	t.Run("binding changes keep the connection and probe nothing new", func(t *testing.T) {
		w := newWorld(t)
		w.attachKubernetes(t, kubernetesAttachInput(w))
		in := update(w)
		in.AllowedNamespaces, in.AllowedNames = ptr("prod-*"), ptr("")
		config, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in)
		if err != nil {
			t.Fatalf("UpdateKubernetes: %v", err)
		}
		rec := w.storedKubernetes(t).Record()
		if rec.AllowedNamespaces != "prod-*" || rec.AllowedNames != "" || *rec.KubernetesHost != kubernetesHost ||
			string(rec.EncryptedTokenReviewerJWT) != "enc:reviewer-jwt" || config.CACert != "ca-pem" {
			t.Fatalf("stored = %+v", rec)
		}
		assertCalls(t, w)
	})

	t.Run("a new host with a new reviewer JWT is probed and stored", func(t *testing.T) {
		w := newWorld(t)
		w.attachKubernetes(t, kubernetesAttachInput(w))
		in := update(w)
		in.SetKubernetesHost, in.KubernetesHost, in.TokenReviewerJWT = true, ptr("https://other.example.com"), ptr("other-jwt")
		if _, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in); err != nil {
			t.Fatalf("UpdateKubernetes: %v", err)
		}
		assertCalls(t, w, "connectivity direct https://other.example.com", "reviewer direct https://other.example.com")
		rec := w.storedKubernetes(t).Record()
		if *rec.KubernetesHost != "https://other.example.com" || string(rec.EncryptedTokenReviewerJWT) != "enc:other-jwt" {
			t.Fatalf("stored = %+v", rec)
		}
	})

	t.Run("an empty reviewer JWT keeps the stored one and null removes it", func(t *testing.T) {
		w := newWorld(t)
		w.attachKubernetes(t, kubernetesAttachInput(w))
		in := update(w)
		in.TokenReviewerJWT = ptr("")
		if _, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in); err != nil {
			t.Fatalf("UpdateKubernetes: %v", err)
		}
		if !w.storedKubernetes(t).HasTokenReviewerJWT() {
			t.Fatal("an empty reviewer JWT removed the stored one")
		}
		in = update(w)
		in.RemoveTokenReviewerJWT, in.SetKubernetesHost, in.KubernetesHost = true, true, ptr("https://other.example.com")
		if _, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in); err != nil {
			t.Fatalf("UpdateKubernetes: %v", err)
		}
		rec := w.storedKubernetes(t).Record()
		if rec.EncryptedTokenReviewerJWT != nil || *rec.KubernetesHost != "https://other.example.com" {
			t.Fatalf("stored = %+v", rec)
		}
	})

	t.Run("a new CA turns verification on; clearing it needs verification off", func(t *testing.T) {
		w := newWorld(t)
		attach := kubernetesAttachInput(w)
		attach.CACert, attach.TokenReviewerJWT = nil, nil
		w.attachKubernetes(t, attach)
		in := update(w)
		in.CACert = ptr("new-ca")
		if _, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in); err != nil {
			t.Fatalf("UpdateKubernetes: %v", err)
		}
		if rec := w.storedKubernetes(t).Record(); !rec.VerifyTLSCertificate || string(rec.EncryptedCACertificate) != "enc:new-ca" {
			t.Fatalf("stored = %+v", rec)
		}
		before := w.storedKubernetes(t)
		in = update(w)
		in.CACert = ptr("")
		_, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in)
		assertError(t, err, http.StatusBadRequest, models.KubernetesCACertRequiredMessage)
		assertKubernetesUnchanged(t, w, before)
		in.VerifyTLSCertificate = ptr(false)
		if _, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in); err != nil {
			t.Fatalf("UpdateKubernetes: %v", err)
		}
		if rec := w.storedKubernetes(t).Record(); rec.VerifyTLSCertificate || rec.EncryptedCACertificate != nil {
			t.Fatalf("stored = %+v", rec)
		}
	})

	t.Run("moving to a pool drops the gateway", func(t *testing.T) {
		w := newWorld(t)
		gatewayID, poolID := uuid.New(), uuid.New()
		attach := kubernetesAttachInput(w)
		attach.KubernetesHost, attach.CACert, attach.TokenReviewerJWT, attach.TokenReviewMode, attach.GatewayID = nil, nil, nil, ptr("gateway"), &gatewayID
		w.attachKubernetes(t, attach)
		w.k8sHealthy = uuid.New()
		in := update(w)
		in.SetGatewayPool, in.GatewayPoolID = true, &poolID
		if _, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in); err != nil {
			t.Fatalf("UpdateKubernetes: %v", err)
		}
		assertCalls(t, w, "attach pool "+poolID.String(), "connectivity gateway "+w.k8sHealthy.String(), "reviewer gateway "+w.k8sHealthy.String())
		if rec := w.storedKubernetes(t).Record(); rec.GatewayID != nil || rec.GatewayPoolID == nil || *rec.GatewayPoolID != poolID {
			t.Fatalf("stored = %+v", rec)
		}
	})

	repoints := []struct {
		name   string
		change func(in *service.KubernetesUpdateInput)
	}{
		{"another host", func(in *service.KubernetesUpdateInput) {
			in.SetKubernetesHost, in.KubernetesHost = true, ptr("https://attacker.example.com")
		}},
		{"a cleared host", func(in *service.KubernetesUpdateInput) { in.SetKubernetesHost = true }},
		{"a gateway", func(in *service.KubernetesUpdateInput) { in.SetGateway, in.GatewayID = true, ptr(uuid.New()) }},
		{"a pool", func(in *service.KubernetesUpdateInput) { in.SetGatewayPool, in.GatewayPoolID = true, ptr(uuid.New()) }},
		{"another CA", func(in *service.KubernetesUpdateInput) { in.CACert = ptr("attacker-ca") }},
		{"verification off", func(in *service.KubernetesUpdateInput) { in.VerifyTLSCertificate = ptr(false) }},
	}
	for _, tc := range repoints {
		t.Run("a kept reviewer JWT cannot be repointed to "+tc.name, func(t *testing.T) {
			w := newWorld(t)
			before := w.attachKubernetes(t, kubernetesAttachInput(w))
			in := update(w)
			tc.change(in)
			_, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in)
			assertError(t, err, http.StatusBadRequest, "Changing the Kubernetes host, gateway, gateway pool, CA certificate, or TLS verification requires supplying tokenReviewerJwt, because the stored token reviewer JWT cannot be read back. Send the reviewer JWT with this change, or set tokenReviewerJwt to null to remove the stored one.")
			assertKubernetesUnchanged(t, w, before)
			assertCalls(t, w)
		})
	}

	t.Run("resending the stored connection is not a repoint", func(t *testing.T) {
		w := newWorld(t)
		w.attachKubernetes(t, kubernetesAttachInput(w))
		in := update(w)
		in.SetKubernetesHost, in.KubernetesHost, in.CACert, in.VerifyTLSCertificate = true, ptr(kubernetesHost), ptr("ca-pem"), ptr(true)
		if _, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in); err != nil {
			t.Fatalf("UpdateKubernetes: %v", err)
		}
	})

	t.Run("a linked template owns the connection until it is unlinked", func(t *testing.T) {
		w := newWorld(t)
		w.k8sTemplate = &service.KubernetesTemplate{
			ID: uuid.New(), Name: "prod", TokenReviewMode: "api", KubernetesHost: "https://template.example.com", TokenReviewerJWT: "template-jwt",
		}
		attach := kubernetesAttachInput(w)
		attach.TemplateID, attach.KubernetesHost, attach.CACert, attach.TokenReviewerJWT, attach.AllowedAudience = &w.k8sTemplate.ID, nil, nil, nil, nil
		before := w.attachKubernetes(t, attach)

		in := update(w)
		in.AllowedAudience = ptr("mine")
		_, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in)
		assertError(t, err, http.StatusBadRequest, "This identity's Kubernetes auth connection settings are managed by an auth template. Update the template to change them, or unlink the template by setting templateId to null.")
		assertKubernetesUnchanged(t, w, before)

		// Unlinked, the template's reviewer JWT still may not follow the connection elsewhere.
		in = update(w)
		in.UnlinkTemplate, in.SetKubernetesHost, in.KubernetesHost = true, true, ptr("https://attacker.example.com")
		_, err = w.svc.UpdateKubernetes(t.Context(), w.actor, in)
		assertError(t, err, http.StatusBadRequest, "This identity still uses the token reviewer JWT copied from its auth template, so its Kubernetes connection settings (host, gateway, gateway pool, CA certificate, or TLS verification) cannot be changed. Supply your own tokenReviewerJwt with this change, or set tokenReviewerJwt to null to remove the stored one.")
		assertKubernetesUnchanged(t, w, before)

		in = update(w)
		in.UnlinkTemplate, in.TokenReviewerJWT = true, ptr("my-jwt")
		if _, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in); err != nil {
			t.Fatalf("UpdateKubernetes: %v", err)
		}
		rec := w.storedKubernetes(t).Record()
		if rec.TemplateID != nil || rec.ReviewerJWTFromTemplate || string(rec.EncryptedTokenReviewerJWT) != "enc:my-jwt" || *rec.KubernetesHost != "https://template.example.com" {
			t.Fatalf("stored = %+v", rec)
		}
	})

	t.Run("linking a template replaces the connection", func(t *testing.T) {
		w := newWorld(t)
		w.attachKubernetes(t, kubernetesAttachInput(w))
		w.k8sTemplate = &service.KubernetesTemplate{ID: uuid.New(), Name: "prod", TokenReviewMode: "api", KubernetesHost: "https://template.example.com"}
		in := update(w)
		in.TemplateID = &w.k8sTemplate.ID
		if _, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in); err != nil {
			t.Fatalf("UpdateKubernetes: %v", err)
		}
		rec := w.storedKubernetes(t).Record()
		if rec.TemplateID == nil || *rec.KubernetesHost != "https://template.example.com" || rec.EncryptedTokenReviewerJWT != nil ||
			rec.EncryptedCACertificate != nil || rec.VerifyTLSCertificate || rec.AllowedAudience != "" {
			t.Fatalf("stored = %+v", rec)
		}
	})

	t.Run("a failed probe stores nothing", func(t *testing.T) {
		w := newWorld(t)
		before := w.attachKubernetes(t, kubernetesAttachInput(w))
		w.k8sProbeErr = errutil.BadRequest("unreachable")
		in := update(w)
		in.SetKubernetesHost, in.KubernetesHost, in.TokenReviewerJWT = true, ptr("https://other.example.com"), ptr("other-jwt")
		_, err := w.svc.UpdateKubernetes(t.Context(), w.actor, in)
		assertError(t, err, http.StatusBadRequest, "unreachable")
		assertKubernetesUnchanged(t, w, before)
	})

	t.Run("an identity without Kubernetes Auth", func(t *testing.T) {
		w := newWorld(t)
		_, err := w.svc.UpdateKubernetes(t.Context(), w.actor, update(w))
		assertError(t, err, http.StatusBadRequest, "Failed to update Kubernetes Auth")
	})
}

func TestGetAndRevokeKubernetes(t *testing.T) {
	t.Run("an identity without Kubernetes Auth", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID()
		_, err := w.svc.GetKubernetes(t.Context(), w.actor, id)
		assertError(t, err, http.StatusNotFound, "Failed to find Kubernetes Auth for identity with ID "+id)
		_, err = w.svc.RevokeKubernetes(t.Context(), w.actor, id)
		assertError(t, err, http.StatusBadRequest, "The identity does not have kubernetes auth")
		if len(w.revocations) != 0 {
			t.Fatalf("revocations = %v", w.revocations)
		}
	})

	t.Run("get answers the CA decrypted and revoke deletes the config", func(t *testing.T) {
		w := newWorld(t)
		id := w.identity.ID()
		w.attachKubernetes(t, kubernetesAttachInput(w))
		got, err := w.svc.GetKubernetes(t.Context(), w.actor, id)
		if err != nil || got.CACert != "ca-pem" || !got.Auth.HasTokenReviewerJWT() {
			t.Fatalf("GetKubernetes = %+v, %v", got, err)
		}
		revoked, err := w.svc.RevokeKubernetes(t.Context(), w.actor, id)
		if err != nil || revoked.Auth.ID() != got.Auth.ID() || revoked.CACert != "" {
			t.Fatalf("RevokeKubernetes = %+v, %v", revoked, err)
		}
		if w.storedKubernetes(t) != nil || len(w.revocations) != 1 {
			t.Fatalf("after revoke: stored=%v revocations=%v", w.storedKubernetes(t), w.revocations)
		}
	})
}

func TestLoginKubernetes(t *testing.T) {
	login := func(w *world) (*service.KubernetesLogin, error) {
		return w.svc.LoginKubernetes(context.Background(), service.KubernetesLoginInput{IdentityID: w.identity.ID(), JWT: "sa-jwt"})
	}
	authenticated := func(username string, audiences ...string) *service.KubernetesReview {
		return &service.KubernetesReview{HasStatus: true, Authenticated: true, Username: username, Audiences: audiences}
	}

	t.Run("the stored reviewer reviews the token against the API server", func(t *testing.T) {
		w := newWorld(t)
		w.attachKubernetes(t, kubernetesAttachInput(w))
		w.k8sReview = authenticated("system:serviceaccount:default:app", "infisical")
		got, err := login(w)
		if err != nil {
			t.Fatalf("LoginKubernetes: %v", err)
		}
		assertCalls(t, w, "review direct "+kubernetesHost)
		if w.k8sReviewed.ReviewerJWT != "reviewer-jwt" || w.k8sReviewed.ServiceAccountJWT != "sa-jwt" || w.k8sReviewed.AllowedAudience != "infisical" || w.k8sReviewed.UseGatewayServiceAccount {
			t.Fatalf("reviewed with %+v", w.k8sReviewed)
		}
		want := mi.IdentityAuthDetails{Kubernetes: &auth.AuthKubernetes{Namespace: "default", Name: "app"}}
		if !reflect.DeepEqual(w.verified.IdentityAuth, want) || got.AccessToken == "" {
			t.Fatalf("verified = %+v", w.verified)
		}
	})

	t.Run("without a stored reviewer the token reviews itself", func(t *testing.T) {
		w := newWorld(t)
		in := kubernetesAttachInput(w)
		in.TokenReviewerJWT = nil
		w.attachKubernetes(t, in)
		w.k8sReview = authenticated("system:serviceaccount:default:app", "infisical")
		if _, err := login(w); err != nil {
			t.Fatalf("LoginKubernetes: %v", err)
		}
		if w.k8sReviewed.ReviewerJWT != "sa-jwt" {
			t.Fatalf("reviewed with %+v", w.k8sReviewed)
		}
	})

	t.Run("gateway mode has the pool's gateway review with its own service account", func(t *testing.T) {
		w := newWorld(t)
		poolID := uuid.New()
		w.k8sHealthy = uuid.New()
		in := kubernetesAttachInput(w)
		in.KubernetesHost, in.CACert, in.TokenReviewerJWT, in.TokenReviewMode, in.GatewayPoolID = nil, nil, nil, ptr("gateway"), &poolID
		w.attachKubernetes(t, in)
		w.k8sReview = authenticated("system:serviceaccount:default:app", "infisical")
		if _, err := login(w); err != nil {
			t.Fatalf("LoginKubernetes: %v", err)
		}
		// The route names the pool, so the gateway domain picks the member and fails over.
		assertCalls(t, w, "review pool "+poolID.String())
		if !w.k8sReviewed.UseGatewayServiceAccount || w.k8sReviewed.ReviewerJWT != "" || w.k8sRoute.GatewayID != nil {
			t.Fatalf("reviewed with %+v over %+v", w.k8sReviewed, w.k8sRoute)
		}
	})

	t.Run("API mode behind a gateway tunnels to the API server and never connects directly", func(t *testing.T) {
		w := newWorld(t)
		gatewayID := uuid.New()
		in := kubernetesAttachInput(w)
		in.KubernetesHost, in.GatewayID = ptr("https://k8s.example.com"), &gatewayID
		w.attachKubernetes(t, in)
		w.k8sReview = authenticated("system:serviceaccount:default:app", "infisical")
		if _, err := login(w); err != nil {
			t.Fatalf("LoginKubernetes: %v", err)
		}
		assertCalls(t, w, "review gateway "+gatewayID.String())
		if w.k8sRoute.TargetHost != "k8s.example.com" || w.k8sRoute.TargetPort != 443 || w.k8sRoute.CACert != "ca-pem" || w.k8sReviewed.ReviewerJWT != "reviewer-jwt" {
			t.Fatalf("route = %+v, reviewed with %+v", w.k8sRoute, w.k8sReviewed)
		}
	})

	reviewError := "token expired"
	refusals := []struct {
		name    string
		review  *service.KubernetesReview
		err     error
		status  int
		message string
	}{
		{"a review error", &service.KubernetesReview{HasStatus: true, Error: &reviewError}, nil, http.StatusUnauthorized, "token expired"},
		{"an unauthenticated token", &service.KubernetesReview{HasStatus: true}, nil, http.StatusUnauthorized, "Kubernetes token not authenticated"},
		{"a username that is no service account", authenticated("system:node:worker"), nil, http.StatusBadRequest,
			`Invalid Kubernetes service account username format: "system:node:worker". Expected format: system:serviceaccount:<namespace>:<name>`},
		{"another namespace", authenticated("system:serviceaccount:other:app", "infisical"), nil, http.StatusUnauthorized, "Access denied: K8s namespace not allowed."},
		{"another name", authenticated("system:serviceaccount:default:cron", "infisical"), nil, http.StatusUnauthorized, "Access denied: K8s name not allowed."},
		{"another audience", authenticated("system:serviceaccount:default:app", "else"), nil, http.StatusUnauthorized, "Access denied: K8s audience not allowed."},
		{"an API server refusal", nil, errutil.Unauthorized("reviewer unauthorized"), http.StatusUnauthorized, "reviewer unauthorized"},
		{"an unexpected failure", nil, context.DeadlineExceeded, http.StatusBadRequest, "context deadline exceeded"},
	}
	for _, tc := range refusals {
		t.Run(tc.name, func(t *testing.T) {
			w := newWorld(t)
			w.attachKubernetes(t, kubernetesAttachInput(w))
			w.k8sReview, w.k8sReviewErr = tc.review, tc.err
			_, err := login(w)
			assertError(t, err, tc.status, tc.message)
		})
	}

	t.Run("an identity without Kubernetes Auth", func(t *testing.T) {
		w := newWorld(t)
		_, err := login(w)
		assertError(t, err, http.StatusNotFound, "Kubernetes auth method not found for identity, did you configure Kubernetes auth?")
		assertCalls(t, w)
	})
}
