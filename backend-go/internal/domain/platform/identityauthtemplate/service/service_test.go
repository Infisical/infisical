package service_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/models"
	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/service"
	"github.com/infisical/api/internal/domain/platform/identityauthtemplate/store"
	identityauthtemplatetest "github.com/infisical/api/internal/domain/platform/identityauthtemplate/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type cipher struct{}

func (cipher) Encrypt(p []byte) ([]byte, error) { return append([]byte("enc:"), p...), nil }
func (cipher) Decrypt(c []byte) ([]byte, error) { return bytes.TrimPrefix(c, []byte("enc:")), nil }

type world struct {
	store        *identityauthtemplatetest.FakeStore
	svc          *service.Service
	actor        *auth.Identity
	orgID        string
	plan         service.Plan
	capReached   bool
	denied       map[service.Action]bool
	editDenied   map[string]bool
	adminIDs     []string
	privateHosts []string
	unresolvable []string
	gateways     []string
	checkedAuth  []string
}

func newWorld(t *testing.T) *world {
	t.Helper()
	orgID := uuid.New()
	w := &world{
		store: identityauthtemplatetest.NewFakeStore(), orgID: orgID.String(),
		actor:  &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID},
		plan:   service.Plan{AuthTemplates: true, Gateway: true, GatewayPool: true},
		denied: map[service.Action]bool{}, editDenied: map[string]bool{},
	}
	stores := service.Stores{Templates: w.store, Links: w.store}
	w.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Tx: pgtx.NewInMemoryRunner(stores, w.store.Snapshot), Stores: stores,
		Plans: w, Cap: w, Permissions: w, IdentityAccess: w, InstanceAdmins: w, Orgs: w, Cipher: w, URLGuard: w, Gateways: w,
	})
	return w
}

func (w *world) Plan(context.Context, string) (service.Plan, error) { return w.plan, nil }
func (w *world) IsCapped(context.Context, string) bool              { return true }
func (w *world) AssertWithin(context.Context, string, int) error {
	if w.capReached {
		return errutil.BadRequest("Your organization and its sub-organizations already have the maximum of 1 machine identity auth templates. Delete templates you no longer use before creating another.")
	}
	return nil
}

func (w *world) AssertTemplateAction(_ context.Context, _ *auth.Identity, _ string, action service.Action) error {
	if w.denied[action] {
		return errutil.PermissionDenied(string(action), "machine-identity-auth-template", []any{})
	}
	return nil
}
func (w *world) AssertAttachGateway(context.Context, *auth.Identity, string) error     { return nil }
func (w *world) AssertAttachGatewayPool(context.Context, *auth.Identity, string) error { return nil }

func (w *world) AssertEditAuth(_ context.Context, _ *auth.Identity, _ string, u store.Usage, message string) error {
	w.checkedAuth = append(w.checkedAuth, u.IdentityID)
	if w.editDenied[u.IdentityID] {
		return errutil.Forbidden("%s", message).WithName("PermissionBoundaryError")
	}
	return nil
}

func (w *world) AdminIdentityIDs(context.Context) ([]string, error)        { return w.adminIDs, nil }
func (w *world) RootOrgID(_ context.Context, orgID string) (string, error) { return orgID, nil }
func (w *world) OrganizationCipher(context.Context, string) (service.Cipher, error) {
	return cipher{}, nil
}

func (w *world) AssertAllowed(_ context.Context, rawURL string) error {
	for _, host := range w.privateHosts {
		if strings.Contains(rawURL, "://"+host) {
			return errutil.BadRequest("Local IPs not allowed as URL")
		}
	}
	return nil
}

func (w *world) AssertResolvable(ctx context.Context, rawURL, label string) error {
	for _, host := range w.unresolvable {
		if strings.Contains(rawURL, host) {
			return errutil.BadRequest("Could not resolve the host of the %s '%s'. Check the URL and that the host resolves from Infisical.", label, rawURL)
		}
	}
	return w.AssertAllowed(ctx, rawURL)
}

func (w *world) AssertIndividualGatewayAllowed(context.Context, string, *string, *string) error {
	return nil
}
func (w *world) GatewayExists(_ context.Context, _ string, id string) (bool, error) {
	for _, g := range w.gateways {
		if g == id {
			return true, nil
		}
	}
	return false, nil
}
func (w *world) PoolExists(context.Context, string, string) (bool, error) { return true, nil }

func assertError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || (message != "" && e.Message != message) {
		t.Fatalf("error = %v, want %d %q", err, status, message)
	}
}

func (w *world) create(t *testing.T, method models.Method, fields map[string]any) *service.View {
	t.Helper()
	v, err := w.svc.Create(t.Context(), w.actor, service.CreateInput{Name: "tpl", AuthMethod: method, Fields: fields})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	return v
}

func ldapFields() map[string]any {
	return map[string]any{"url": "ldaps://ldap.example.com", "bindDN": "cn=admin", "bindPass": "secret", "searchBase": "dc=example"}
}

func oidcFields() map[string]any {
	return map[string]any{"oidcDiscoveryUrl": "https://issuer.example.com", "boundIssuer": "https://issuer.example.com", "boundAudiences": "a", "caCert": "CA"}
}

func (w *world) link(method models.Method, templateID string, identityID string) {
	w.store.AddConfig(&identityauthtemplatetest.FakeConfig{
		AuthMethod: string(method), OrgID: w.orgID, TemplateID: &templateID,
		Usage: store.Usage{IdentityID: identityID, IdentityName: "id-" + identityID[:4]}, Columns: map[string]any{},
	})
}

func TestCreateStoresGatewayInColumnsAndRedactsReviewerJWT(t *testing.T) {
	w := newWorld(t)
	gatewayID := uuid.NewString()
	w.gateways = []string{gatewayID}
	v := w.create(t, models.MethodKubernetes, map[string]any{
		"tokenReviewMode": "gateway", "gatewayId": gatewayID, "tokenReviewerJwt": "jwt", "allowedAudience": "",
	})
	if g := v.Template.GatewayColumns().GatewayV2ID; g == nil || *g != gatewayID {
		t.Fatalf("gatewayV2Id = %v", g)
	}
	if bytes.Contains(v.Template.EncryptedFields(), []byte(gatewayID)) {
		t.Fatal("gateway stored in the encrypted fields")
	}
	if v.Fields["hasTokenReviewerJwt"] != true || v.Fields["tokenReviewerJwt"] != nil || v.Fields["gatewayId"] != gatewayID {
		t.Fatalf("fields = %v", v.Fields)
	}
}

func TestCreateRefusals(t *testing.T) {
	cases := map[string]struct {
		setup   func(w *world)
		method  models.Method
		fields  map[string]any
		status  int
		message string
	}{
		"private LDAP URL": {
			setup: func(w *world) { w.privateHosts = []string{"ldap.example.com"} }, method: models.MethodLDAP, fields: ldapFields(),
			status: 400, message: "Local IPs not allowed as URL",
		},
		"past the per-org limit": {
			setup: func(w *world) { w.capReached = true }, method: models.MethodLDAP, fields: ldapFields(), status: 400,
		},
		"no plan": {
			setup: func(w *world) { w.plan.AuthTemplates = false }, method: models.MethodLDAP, fields: ldapFields(),
			status: 400, message: service.PlanMessage,
		},
		"no permission": {
			setup: func(w *world) { w.denied[service.ActionCreate] = true }, method: models.MethodLDAP, fields: ldapFields(), status: 403,
		},
		"unknown gateway": {
			method: models.MethodKubernetes, fields: map[string]any{"tokenReviewMode": "gateway", "gatewayId": uuid.NewString()}, status: 400,
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			if tc.setup != nil {
				tc.setup(w)
			}
			_, err := w.svc.Create(t.Context(), w.actor, service.CreateInput{Name: "tpl", AuthMethod: tc.method, Fields: tc.fields})
			assertError(t, err, tc.status, tc.message)
			if _, total, _ := w.store.ListByOrg(t.Context(), w.orgID, store.Page{}); total != 0 {
				t.Fatalf("stored %d templates", total)
			}
		})
	}
}

func TestUpdateKubernetesHost(t *testing.T) {
	t.Run("refuses a private scheme-less host without a gateway", func(t *testing.T) {
		w := newWorld(t)
		v := w.create(t, models.MethodKubernetes, map[string]any{"tokenReviewMode": "api", "kubernetesHost": "k8s.example.com"})
		w.privateHosts = []string{"10.0.0.1"}
		_, _, err := w.svc.Update(t.Context(), w.actor, service.UpdateInput{TemplateID: v.Template.ID(), Patch: map[string]any{"kubernetesHost": "10.0.0.1"}})
		assertError(t, err, 400, "Local IPs not allowed as URL")
	})
	t.Run("allows a private host behind the template's gateway", func(t *testing.T) {
		w := newWorld(t)
		gatewayID := uuid.NewString()
		w.gateways = []string{gatewayID}
		v := w.create(t, models.MethodKubernetes, map[string]any{"tokenReviewMode": "api", "kubernetesHost": "k8s.example.com", "gatewayId": gatewayID})
		w.privateHosts = []string{"10.0.0.1"}
		if _, _, err := w.svc.Update(t.Context(), w.actor, service.UpdateInput{TemplateID: v.Template.ID(), Patch: map[string]any{"kubernetesHost": "10.0.0.1"}}); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("refuses when the patch clears the gateway", func(t *testing.T) {
		w := newWorld(t)
		gatewayID := uuid.NewString()
		w.gateways = []string{gatewayID}
		v := w.create(t, models.MethodKubernetes, map[string]any{"tokenReviewMode": "api", "kubernetesHost": "10.0.0.1", "gatewayId": gatewayID})
		w.privateHosts = []string{"10.0.0.1"}
		_, _, err := w.svc.Update(t.Context(), w.actor, service.UpdateInput{TemplateID: v.Template.ID(), Patch: map[string]any{"gatewayId": nil}})
		assertError(t, err, 400, "Local IPs not allowed as URL")
		after, _ := w.store.FindInOrg(t.Context(), v.Template.ID(), w.orgID, pgtx.Primary)
		if after.GatewayColumns().GatewayV2ID == nil {
			t.Fatal("gateway cleared by a refused edit")
		}
	})
}

func TestUpdateOIDCCopiesMergedConnection(t *testing.T) {
	w := newWorld(t)
	v := w.create(t, models.MethodOIDC, oidcFields())
	identityID := uuid.NewString()
	w.link(models.MethodOIDC, v.Template.ID(), identityID)
	_, propagation, err := w.svc.Update(t.Context(), w.actor, service.UpdateInput{TemplateID: v.Template.ID(), Patch: map[string]any{"boundIssuer": "https://new"}})
	if err != nil {
		t.Fatal(err)
	}
	cfg := w.store.Config(string(models.MethodOIDC), identityID)
	if cfg.Columns["oidcDiscoveryUrl"] != "https://issuer.example.com" || cfg.Columns["boundIssuer"] != "https://new" {
		t.Fatalf("columns = %v", cfg.Columns)
	}
	if !bytes.Equal(cfg.Columns["encryptedCaCertificate"].([]byte), []byte("enc:CA")) {
		t.Fatalf("ca = %v", cfg.Columns["encryptedCaCertificate"])
	}
	if propagation.AuthMethod != "oidc" || len(propagation.Identities) != 1 || propagation.Identities[0].ID != identityID || propagation.TemplateName != "tpl" {
		t.Fatalf("propagation = %+v", propagation)
	}
}

func TestUpdateOIDCRefusesUnresolvableHostUnchanged(t *testing.T) {
	w := newWorld(t)
	v := w.create(t, models.MethodOIDC, oidcFields())
	identityID := uuid.NewString()
	w.link(models.MethodOIDC, v.Template.ID(), identityID)
	w.unresolvable = []string{"nowhere.example"}
	_, _, err := w.svc.Update(t.Context(), w.actor, service.UpdateInput{TemplateID: v.Template.ID(), Patch: map[string]any{"oidcDiscoveryUrl": "https://nowhere.example"}})
	assertError(t, err, 400, "Could not resolve the host of the OIDC discovery URL 'https://nowhere.example'. Check the URL and that the host resolves from Infisical.")
	if len(w.store.Config(string(models.MethodOIDC), identityID).Columns) != 0 {
		t.Fatal("config changed")
	}
}

func TestUpdateRefusesForeignPatchKeys(t *testing.T) {
	w := newWorld(t)
	v := w.create(t, models.MethodOIDC, oidcFields())
	_, _, err := w.svc.Update(t.Context(), w.actor, service.UpdateInput{TemplateID: v.Template.ID(), Patch: map[string]any{"boundIssuer": "x", "bindPass": "p"}})
	assertError(t, err, 400, "")
	after, _ := w.svc.Get(t.Context(), w.actor, v.Template.ID())
	if after.Fields["boundIssuer"] != "https://issuer.example.com" {
		t.Fatal("template changed")
	}
}

func TestUpdateLinkedIdentityAuthorization(t *testing.T) {
	t.Run("refuses a field patch the editor cannot apply to a linked identity", func(t *testing.T) {
		w := newWorld(t)
		v := w.create(t, models.MethodOIDC, oidcFields())
		identityID := uuid.NewString()
		w.link(models.MethodOIDC, v.Template.ID(), identityID)
		w.editDenied[identityID] = true
		_, _, err := w.svc.Update(t.Context(), w.actor, service.UpdateInput{TemplateID: v.Template.ID(), Patch: map[string]any{"boundIssuer": "https://new"}})
		assertError(t, err, 403, "Failed to update auth template linked to identity with more privileged role")
		if len(w.store.Config(string(models.MethodOIDC), identityID).Columns) != 0 {
			t.Fatal("config changed")
		}
	})
	t.Run("lets a rename through without edit-auth", func(t *testing.T) {
		w := newWorld(t)
		v := w.create(t, models.MethodOIDC, oidcFields())
		identityID := uuid.NewString()
		w.link(models.MethodOIDC, v.Template.ID(), identityID)
		w.editDenied[identityID] = true
		name := "renamed"
		updated, _, err := w.svc.Update(t.Context(), w.actor, service.UpdateInput{TemplateID: v.Template.ID(), Name: &name})
		if err != nil || updated.Template.Name() != "renamed" || len(w.checkedAuth) != 0 {
			t.Fatalf("rename: %v %v", err, w.checkedAuth)
		}
	})
	t.Run("refuses when a linked identity is a server admin", func(t *testing.T) {
		w := newWorld(t)
		v := w.create(t, models.MethodOIDC, oidcFields())
		identityID := uuid.NewString()
		w.link(models.MethodOIDC, v.Template.ID(), identityID)
		w.adminIDs = []string{identityID}
		_, _, err := w.svc.Update(t.Context(), w.actor, service.UpdateInput{TemplateID: v.Template.ID(), Patch: map[string]any{"boundIssuer": "https://new"}})
		assertError(t, err, 403, "Auth template 'tpl' is linked to server admin identity 'id-"+identityID[:4]+"'. Ask a server admin to update it, or unlink the identity from the template first.")
		w.actor.IsSuperAdmin = true
		if _, _, err := w.svc.Update(t.Context(), w.actor, service.UpdateInput{TemplateID: v.Template.ID(), Patch: map[string]any{"boundIssuer": "https://new"}}); err != nil {
			t.Fatal(err)
		}
	})
}

func TestUpdateLDAP(t *testing.T) {
	t.Run("refuses a URL change without the bind password", func(t *testing.T) {
		w := newWorld(t)
		v := w.create(t, models.MethodLDAP, ldapFields())
		_, _, err := w.svc.Update(t.Context(), w.actor, service.UpdateInput{TemplateID: v.Template.ID(), Patch: map[string]any{"url": "ldaps://other.example.com"}})
		assertError(t, err, 400, "Changing an LDAP auth template's URL requires supplying bindPass. The stored bind password cannot be read back, and the new URL is applied to every identity linked to this template.")
	})
	t.Run("copies only the patched credentials, encrypted", func(t *testing.T) {
		w := newWorld(t)
		v := w.create(t, models.MethodLDAP, ldapFields())
		identityID := uuid.NewString()
		w.link(models.MethodLDAP, v.Template.ID(), identityID)
		w.privateHosts = []string{"ldap.example.com"}
		_, _, err := w.svc.Update(t.Context(), w.actor, service.UpdateInput{TemplateID: v.Template.ID(), Patch: map[string]any{"bindPass": "new"}})
		if err != nil {
			t.Fatal(err)
		}
		cols := w.store.Config(string(models.MethodLDAP), identityID).Columns
		if !bytes.Equal(cols["encryptedBindPass"].([]byte), []byte("enc:new")) || cols["url"] != nil {
			t.Fatalf("columns = %v", cols)
		}
	})
}

func TestUpdateMissingTemplate(t *testing.T) {
	w := newWorld(t)
	_, _, err := w.svc.Update(t.Context(), w.actor, service.UpdateInput{TemplateID: uuid.NewString(), Patch: map[string]any{"boundIssuer": "x"}})
	assertError(t, err, 404, "Template not found")
}

func TestDeleteUnlinksAndKeepsCopiedSettings(t *testing.T) {
	w := newWorld(t)
	v := w.create(t, models.MethodOIDC, oidcFields())
	identityID := uuid.NewString()
	w.link(models.MethodOIDC, v.Template.ID(), identityID)
	w.store.Config(string(models.MethodOIDC), identityID)
	deleted, propagation, err := w.svc.Delete(t.Context(), w.actor, v.Template.ID())
	if err != nil || deleted.Name != "tpl" || len(propagation.Identities) != 1 {
		t.Fatalf("delete: %v %+v", err, propagation)
	}
	if cfg := w.store.Config(string(models.MethodOIDC), identityID); cfg.TemplateID != nil {
		t.Fatal("config still linked")
	}
	if _, err := w.svc.Get(t.Context(), w.actor, v.Template.ID()); err == nil {
		t.Fatal("template still there")
	}
}

func TestDeleteRefusedWithoutPermissionLeavesStateUnchanged(t *testing.T) {
	w := newWorld(t)
	v := w.create(t, models.MethodOIDC, oidcFields())
	w.denied[service.ActionDelete] = true
	_, _, err := w.svc.Delete(t.Context(), w.actor, v.Template.ID())
	assertError(t, err, 403, "")
	if found, _ := w.store.FindInOrg(t.Context(), v.Template.ID(), w.orgID, pgtx.Primary); found == nil {
		t.Fatal("template deleted")
	}
}

func TestUnlinkOnlyNamedIdentities(t *testing.T) {
	w := newWorld(t)
	v := w.create(t, models.MethodLDAP, ldapFields())
	first, second := uuid.NewString(), uuid.NewString()
	w.link(models.MethodLDAP, v.Template.ID(), first)
	w.link(models.MethodLDAP, v.Template.ID(), second)
	propagation, err := w.svc.UnlinkUsages(t.Context(), w.actor, v.Template.ID(), []string{first})
	if err != nil || len(propagation.Identities) != 1 || propagation.Identities[0].ID != first {
		t.Fatalf("unlink: %v %+v", err, propagation)
	}
	if w.store.Config("ldap", first).TemplateID != nil || w.store.Config("ldap", second).TemplateID == nil {
		t.Fatal("wrong identities unlinked")
	}
}

func TestGet(t *testing.T) {
	w := newWorld(t)
	v := w.create(t, models.MethodLDAP, ldapFields())
	got, err := w.svc.Get(t.Context(), w.actor, v.Template.ID())
	if err != nil || got.Fields["hasBindPass"] != true || got.Fields["bindPass"] != nil || got.Fields["url"] != "ldaps://ldap.example.com" {
		t.Fatalf("get: %v %v", err, got)
	}
	other := newWorld(t)
	_, err = w.svc.Get(t.Context(), other.actor, v.Template.ID())
	assertError(t, err, 404, "Template not found")
}

func TestResolveForLink(t *testing.T) {
	w := newWorld(t)
	v := w.create(t, models.MethodLDAP, ldapFields())
	w.plan.AuthTemplates = false
	in := service.LinkInput{OrgID: w.orgID, TemplateID: v.Template.ID(), Method: models.MethodLDAP, NotFoundLabel: "LDAP"}
	_, err := w.svc.ResolveForLink(t.Context(), w.actor, in)
	assertError(t, err, 400, service.PlanMessage)

	in.AlreadyLinked = true
	linked, err := w.svc.ResolveForLink(t.Context(), w.actor, in)
	if err != nil || linked.Fields["bindPass"] != "secret" {
		t.Fatalf("resolve: %v %v", err, linked)
	}
	w.denied[service.ActionAttach] = true
	_, err = w.svc.ResolveForLink(t.Context(), w.actor, in)
	assertError(t, err, 403, "")

	w.denied[service.ActionAttach] = false
	in.Method, in.NotFoundLabel = models.MethodOIDC, "OIDC"
	_, err = w.svc.ResolveForLink(t.Context(), w.actor, in)
	assertError(t, err, 404, "OIDC auth template with ID '"+v.Template.ID()+"' not found")
}
