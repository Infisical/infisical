package service

import (
	"errors"
	"testing"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/errutil"
)

var tokenMethod = resourceauth.SetMethodInput{Method: resourceauthmodels.MethodToken}

func (h *gatewayHarness) gatewayCount(t *testing.T) int {
	t.Helper()
	count, err := h.fake.Gateways().CountInOrgTree(t.Context(), h.orgID)
	if err != nil {
		t.Fatal(err)
	}
	return count
}

func TestGatewayCreate_BindsItsAuthMethod(t *testing.T) {
	h := newGatewayHarness(t)
	created, err := h.svc.Create(t.Context(), actorIn(h.orgID), "gw-1", tokenMethod)
	if err != nil {
		t.Fatal(err)
	}
	gateway := created.Gateway
	if gateway.Name() != "gw-1" || gateway.OrgID() != h.orgID || gateway.IdentityID() != nil || gateway.TokenVersion() != 0 {
		t.Fatalf("created = %+v", gateway)
	}
	want := resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceGateway, ID: gateway.ID()}
	if len(h.binder.bound) != 1 || h.binder.bound[0] != want {
		t.Fatalf("bound = %+v, want %+v", h.binder.bound, want)
	}
	if !created.AuthMethod.CanRevoke {
		t.Fatal("the auth method read after the create was dropped")
	}
}

func TestGatewayCreate_Rejections(t *testing.T) {
	cases := []struct {
		name    string
		arrange func(h *gatewayHarness)
		method  resourceauth.SetMethodInput
		gwName  string
		message string
	}{
		{name: "no permission", arrange: func(h *gatewayHarness) { h.deny(ActionCreateGateways) }, method: tokenMethod, gwName: "gw-new", message: "denied"},
		{name: "name taken in the org", arrange: func(*gatewayHarness) {}, method: tokenMethod, gwName: "taken", message: "already exists"},
		{
			name: "at the plan's gateway limit",
			arrange: func(h *gatewayHarness) {
				h.deps.License = fakeLicense{limits: map[string]any{string(licensemodels.LimitPlatformGatewaysPerOrg): 1}}
			},
			method: tokenMethod, gwName: "gw-new",
			message: "Your organization and its sub-organizations already have the maximum of 1 gateways. Delete gateways you no longer use before creating another.",
		},
		{
			name:    "auth method refused: the gateway row is rolled back",
			arrange: func(h *gatewayHarness) { h.binder.err = errors.New("bind refused") },
			method:  tokenMethod, gwName: "gw-new", message: "bind refused",
		},
		{
			name:    "kubernetes reviewer not attachable",
			arrange: func(h *gatewayHarness) { h.deps.Attach = &fakeAttach{err: errutil.Forbidden("attach denied")} },
			method:  kubernetesMethod("reviewer", "", resourceauthmodels.TokenReviewModeAPI), gwName: "gw-new", message: "attach denied",
		},
		{
			name: "kubernetes cluster preflight fails",
			arrange: func(h *gatewayHarness) {
				h.deps.Kubernetes = &fakeKubernetesSetup{preflightErr: errutil.BadRequest("cluster unreachable")}
			},
			method: kubernetesMethod("", "", resourceauthmodels.TokenReviewModeAPI), gwName: "gw-new", message: "cluster unreachable",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newGatewayHarness(t)
			h.seed(t, h.orgID, "taken", nil)
			tc.arrange(h)
			actor := actorIn(h.orgID)
			actor.RootOrgID = actor.OrgID
			_, err := h.svc.Create(t.Context(), actor, tc.gwName, tc.method)
			if err == nil {
				t.Fatal("create succeeded")
			}
			if tc.message != "denied" && tc.message != "already exists" && err.Error() != tc.message {
				t.Fatalf("err = %q, want %q", err, tc.message)
			}
			if got := h.gatewayCount(t); got != 1 {
				t.Fatalf("gateways in the org = %d, want only the seeded one", got)
			}
			if len(h.binder.bound) != 0 {
				t.Fatalf("bound %+v for a refused create", h.binder.bound)
			}
		})
	}
}

func TestGatewayCreate_KubernetesPreflightsBeforeTheInsert(t *testing.T) {
	h := newGatewayHarness(t)
	actor := actorIn(h.orgID)
	actor.RootOrgID = actor.OrgID
	setup := h.deps.Kubernetes.(*fakeKubernetesSetup)
	attach := h.deps.Attach.(*fakeAttach)

	if _, err := h.svc.Create(t.Context(), actor, "gw-direct", kubernetesMethod("", "", resourceauthmodels.TokenReviewModeAPI)); err != nil {
		t.Fatal(err)
	}
	if len(attach.calls) != 0 || len(setup.preflighted) != 1 {
		t.Fatalf("a direct cluster ran attach %+v, preflight %d", attach.calls, len(setup.preflighted))
	}
	if _, err := h.svc.Create(t.Context(), actor, "gw-reviewed", kubernetesMethod("reviewer", "", resourceauthmodels.TokenReviewModeGateway)); err != nil {
		t.Fatal(err)
	}
	if len(attach.calls) != 1 || attach.calls[0].proxy.TokenReviewMode != "gateway" || len(h.binder.bound) != 2 {
		t.Fatalf("attach %+v, bound %+v", attach.calls, h.binder.bound)
	}
}
