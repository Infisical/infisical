package service

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/store"
	ldapconfigtest "github.com/infisical/api/internal/domain/platform/userfederation/ldapconfig/testing"
	ssomodels "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakePermission struct {
	denied        map[Action]bool
	ssoEditDenied bool
}

func (p *fakePermission) AssertLdap(_ context.Context, _ *auth.Identity, action Action) error {
	if p.denied[action] {
		return errutil.Forbidden("not allowed").WithName("PermissionDenied")
	}
	return nil
}

func (p *fakePermission) AssertSsoEdit(context.Context, *auth.Identity) error {
	if p.ssoEditDenied {
		return errutil.Forbidden("sso edit not allowed").WithName("PermissionDenied")
	}
	return nil
}

type fakeLicense struct{ features map[string]any }

func (l *fakeLicense) GetPlan(context.Context, uuid.UUID) *licensemodels.Plan {
	plan, err := licensemodels.RestorePlan(l.features)
	if err != nil {
		panic(err)
	}
	return plan
}

func (l *fakeLicense) GetResourceLimits(ctx context.Context, orgID uuid.UUID) licensemodels.ResourceLimits {
	return licensemodels.ResourceLimitsFromPlan(l.GetPlan(ctx, orgID))
}

type fakeOrganizations struct {
	missing        bool
	googleEnforced bool
	ssoEnforced    bool
	verifiedDomain bool
}

func (o *fakeOrganizations) FindOrg(_ context.Context, orgID uuid.UUID) (*Org, error) {
	if o.missing {
		return nil, nil
	}
	return &Org{Name: "Acme", Settings: ssomodels.Restore(ssomodels.Record{
		OrgID: orgID, GoogleSsoAuthEnforced: o.googleEnforced, AuthEnforced: o.ssoEnforced,
	})}, nil
}

func (o *fakeOrganizations) HasVerifiedEmailDomain(context.Context, uuid.UUID) (bool, error) {
	return o.verifiedDomain, nil
}

type fakeMethods struct{ active []ssomodels.ActiveMethod }

func (m *fakeMethods) ListActiveMethods(context.Context, uuid.UUID, pgtx.ReadFrom) ([]ssomodels.ActiveMethod, error) {
	return m.active, nil
}

// fakeEnforcement counts how often enforcement was turned off.
type fakeEnforcement struct{ calls int }

func (e *fakeEnforcement) DisableEnforcement(context.Context, *pgtx.Tx, uuid.UUID) (bool, error) {
	e.calls++
	return true, nil
}

// fakeCipher marks ciphertext with a prefix so a test can tell it from plaintext.
type fakeCipher struct{}

func (fakeCipher) Encrypt(_ context.Context, _ uuid.UUID, plaintext []byte) ([]byte, error) {
	return append([]byte("enc:"), plaintext...), nil
}

func (fakeCipher) Decrypt(_ context.Context, _ uuid.UUID, ciphertext []byte) ([]byte, error) {
	return ciphertext[len("enc:"):], nil
}

// fakeDirectory is a directory whose service account binds unless down, and records what it was asked.
type fakeDirectory struct {
	refusedURLs    []string
	unresolvedURLs []string
	down           bool
	groups         []DirectoryGroup
	bound          []Server
	searches       []string
}

func (d *fakeDirectory) AssertURLAllowed(_ context.Context, url string) error {
	if slices.Contains(d.refusedURLs, url) {
		return errutil.BadRequest("Local IPs not allowed as URL")
	}
	if slices.Contains(d.unresolvedURLs, url) {
		return errors.New("getaddrinfo ENOTFOUND")
	}
	return nil
}

func (d *fakeDirectory) TestConnection(_ context.Context, server *Server) (bool, error) {
	d.bound = append(d.bound, *server)
	return !d.down, nil
}

func (d *fakeDirectory) SearchGroups(_ context.Context, _ *Server, base, filter string) ([]DirectoryGroup, error) {
	d.searches = append(d.searches, base+" "+filter)
	return d.groups, nil
}

type fakeGroups struct {
	owned []Group
	all   []Group
}

func (g *fakeGroups) ListOwnedByOrg(context.Context, uuid.UUID) ([]Group, error) { return g.owned, nil }

func (g *fakeGroups) FindByIDs(_ context.Context, ids []uuid.UUID) ([]Group, error) {
	var found []Group
	for _, group := range g.all {
		if slices.Contains(ids, group.ID) {
			found = append(found, group)
		}
	}
	return found, nil
}

type fixture struct {
	svc         *Service
	store       *ldapconfigtest.FakeStore
	permission  *fakePermission
	license     *fakeLicense
	orgs        *fakeOrganizations
	methods     *fakeMethods
	enforcement *fakeEnforcement
	directory   *fakeDirectory
	groups      *fakeGroups
	actor       *auth.Identity
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{
		store:       ldapconfigtest.NewFakeStore(),
		permission:  &fakePermission{denied: map[Action]bool{}},
		license:     &fakeLicense{features: map[string]any{"ldap": true}},
		orgs:        &fakeOrganizations{verifiedDomain: true},
		methods:     &fakeMethods{},
		enforcement: &fakeEnforcement{},
		directory:   &fakeDirectory{},
		groups:      &fakeGroups{},
		actor:       &auth.Identity{OrgID: uuid.New()},
	}
	f.svc = New(t.Context(), slog.New(slog.DiscardHandler), &Deps{
		Store:      f.store,
		Runner:     pgtx.NewInMemoryRunner[store.Store](f.store, f.store.Snapshot),
		Permission: f.permission, License: f.license, Organizations: f.orgs, Methods: f.methods,
		Enforcement: f.enforcement, Cipher: fakeCipher{}, Directory: f.directory, Groups: f.groups,
	})
	return f
}

func ptr[T any](v T) *T { return &v }

const serverURL = "ldaps://ldap.example.com"

func createInput(isActive bool) *CreateInput {
	return &CreateInput{
		Settings: models.Settings{IsActive: isActive, URL: serverURL, SearchBase: "dc=example,dc=com", GroupSearchBase: "ou=groups"},
		BindDN:   "cn=admin", BindPass: "secret", CaCert: "ca",
	}
}

// seed stores a config and marks it as used.
func (f *fixture) seed(t *testing.T, in *CreateInput) *models.Config {
	t.Helper()
	result, err := f.svc.CreateConfig(t.Context(), f.actor, in)
	if err != nil {
		t.Fatal(err)
	}
	result.Config.RecordUse(time.Now())
	if err := f.store.SaveLastUsed(t.Context(), result.Config); err != nil {
		t.Fatal(err)
	}
	f.directory.bound = nil
	return f.stored(t)
}

func (f *fixture) stored(t *testing.T) *models.Config {
	t.Helper()
	config, err := f.store.FindByOrgID(t.Context(), f.actor.OrgID, pgtx.Primary)
	if err != nil {
		t.Fatal(err)
	}
	return config
}

func assertRefused(t *testing.T, err error, status int, message string) {
	t.Helper()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != status || (message != "" && appErr.Message != message) {
		t.Fatalf("got %v, want %d %q", err, status, message)
	}
}

func TestGetConfig(t *testing.T) {
	t.Run("returns the bind credentials decrypted and only whether a client key is set", func(t *testing.T) {
		f := newFixture(t)
		in := createInput(true)
		in.ClientCertificate, in.ClientKeyCertificate = "cert", "key"
		f.seed(t, in)
		view, err := f.svc.GetConfig(t.Context(), f.actor)
		if err != nil || view.BindDN != "cn=admin" || view.BindPass != "secret" || view.CaCert != "ca" ||
			view.ClientCertificate != "cert" || !view.HasClientKeyCertificate || view.Record.URL != serverURL {
			t.Fatalf("got %+v, %v", view, err)
		}
	})
	t.Run("refuses an actor who cannot read LDAP settings before looking for the config", func(t *testing.T) {
		f := newFixture(t)
		f.permission.denied[ActionRead] = true
		_, err := f.svc.GetConfig(t.Context(), f.actor)
		assertRefused(t, err, http.StatusForbidden, "")
	})
	t.Run("answers not found when the org has no config", func(t *testing.T) {
		f := newFixture(t)
		_, err := f.svc.GetConfig(t.Context(), f.actor)
		assertRefused(t, err, http.StatusNotFound, "Failed to find organization LDAP data in organization with ID '"+f.actor.OrgID.String()+"'")
	})
}

func TestCreateConfig(t *testing.T) {
	t.Run("stores the config with the credentials encrypted once the service account binds", func(t *testing.T) {
		f := newFixture(t)
		result, err := f.svc.CreateConfig(t.Context(), f.actor, createInput(true))
		if err != nil {
			t.Fatal(err)
		}
		rec := f.stored(t).Record()
		if result.OrganizationName != "Acme" || string(rec.EncryptedLdapBindDN) != "enc:cn=admin" ||
			string(rec.EncryptedLdapBindPass) != "enc:secret" || string(rec.EncryptedLdapCaCertificate) != "enc:ca" ||
			rec.EncryptedLdapClientCertificate != nil || !rec.IsActive {
			t.Fatalf("got %+v", rec)
		}
		if len(f.directory.bound) != 1 || f.directory.bound[0].BindPass != "secret" || f.directory.bound[0].URL != serverURL {
			t.Fatalf("bound %+v", f.directory.bound)
		}
	})

	refusals := []struct {
		name    string
		arrange func(*fixture, *CreateInput)
		status  int
		message string
		// binds is whether the refusal comes after the directory was tried.
		binds bool
	}{
		{"the service account does not bind", func(f *fixture, _ *CreateInput) { f.directory.down = true }, http.StatusBadRequest,
			"Failed to establish connection to LDAP directory. Please verify that your credentials are correct.", true},
		{"an actor who cannot create LDAP settings", func(f *fixture, _ *CreateInput) {
			f.permission.denied[ActionCreate] = true
			f.license.features = map[string]any{}
		}, http.StatusForbidden, "not allowed", false},
		{"an org whose plan has no LDAP", func(f *fixture, _ *CreateInput) {
			f.license.features = map[string]any{}
			f.orgs.missing = true
		}, http.StatusBadRequest, "Failed to create LDAP configuration due to plan restriction. Upgrade plan to create LDAP configuration.", false},
		{"an org that does not exist", func(f *fixture, _ *CreateInput) { f.orgs.missing = true }, http.StatusNotFound, "", false},
		{"an org without a verified email domain", func(f *fixture, _ *CreateInput) { f.orgs.verifiedDomain = false }, http.StatusBadRequest,
			"Verify an email domain for this organization before adding an SSO configuration.", false},
		{"an active config while Google OAuth is enforced", func(f *fixture, _ *CreateInput) { f.orgs.googleEnforced = true }, http.StatusBadRequest, "", false},
		{"an active config while another SSO method is active", func(f *fixture, _ *CreateInput) {
			f.methods.active = []ssomodels.ActiveMethod{{Method: ssomodels.ProviderOIDC}}
		}, http.StatusConflict, "Cannot activate LDAP SSO because OIDC SSO is active for this organization. Deactivate OIDC SSO first.", false},
		{"a server URL the instance will not connect to", func(f *fixture, _ *CreateInput) { f.directory.refusedURLs = []string{serverURL} },
			http.StatusBadRequest, "Local IPs not allowed as URL", false},
		{"a client certificate without its key", func(_ *fixture, in *CreateInput) { in.ClientCertificate = "cert" }, http.StatusBadRequest,
			"clientCertificate and clientKeyCertificate must be provided together for mTLS.", false},
	}
	for _, c := range refusals {
		t.Run("refuses "+c.name+" and stores nothing", func(t *testing.T) {
			f := newFixture(t)
			in := createInput(true)
			c.arrange(f, in)
			_, err := f.svc.CreateConfig(t.Context(), f.actor, in)
			assertRefused(t, err, c.status, c.message)
			if f.stored(t) != nil || (len(f.directory.bound) > 0) != c.binds {
				t.Fatalf("stored %v, bound %d times", f.stored(t), len(f.directory.bound))
			}
		})
	}

	t.Run("an inactive config ignores Google enforcement and other active methods", func(t *testing.T) {
		f := newFixture(t)
		f.orgs.googleEnforced = true
		f.methods.active = []ssomodels.ActiveMethod{{Method: ssomodels.ProviderSAML}}
		if _, err := f.svc.CreateConfig(t.Context(), f.actor, createInput(false)); err != nil {
			t.Fatal(err)
		}
	})
}

func TestUpdateConfig(t *testing.T) {
	t.Run("binds with the stored credentials merged with the patch and saves the change", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, createInput(true))
		result, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{URL: ptr("ldaps://new.example.com"), BindPass: ptr("rotated")})
		if err != nil {
			t.Fatal(err)
		}
		want := Server{URL: "ldaps://new.example.com", BindDN: "cn=admin", BindPass: "rotated", CaCert: "ca"}
		if len(f.directory.bound) != 1 || f.directory.bound[0] != want {
			t.Fatalf("bound %+v", f.directory.bound)
		}
		rec := f.stored(t).Record()
		if rec.URL != want.URL || string(rec.EncryptedLdapBindPass) != "enc:rotated" || rec.LastUsed != nil ||
			!result.SsoEnforcementDisabled || f.enforcement.calls != 1 {
			t.Fatalf("got %+v, %+v", rec, result)
		}
	})

	t.Run("removes the client certificate and key when they are sent empty", func(t *testing.T) {
		f := newFixture(t)
		in := createInput(true)
		in.ClientCertificate, in.ClientKeyCertificate = "cert", "key"
		f.seed(t, in)
		if _, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{ClientCertificate: ptr(""), ClientKeyCertificate: ptr("")}); err != nil {
			t.Fatal(err)
		}
		rec := f.stored(t).Record()
		if rec.EncryptedLdapClientCertificate != nil || rec.EncryptedLdapClientKeyCertificate != nil || f.directory.bound[0].ClientCertificate != "" {
			t.Fatalf("got %+v", rec)
		}
	})

	t.Run("leaves enforcement and the last use when the credentials are resent unchanged", func(t *testing.T) {
		f := newFixture(t)
		in := createInput(true)
		in.ClientCertificate, in.ClientKeyCertificate = "cert", "key"
		f.seed(t, in)
		result, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{
			BindDN: ptr("cn=admin"), BindPass: ptr("secret"), CaCert: ptr("ca"), ClientCertificate: ptr("cert"),
			ClientKeyCertificate: ptr("key"), URL: ptr(serverURL), GroupSearchFilter: ptr("(member={{.UserDN}})"),
		})
		if err != nil || result.SsoEnforcementDisabled || f.enforcement.calls != 0 || !f.stored(t).HasBeenUsed() ||
			f.stored(t).Record().GroupSearchFilter != "(member={{.UserDN}})" {
			t.Fatalf("got %+v, %v", result, err)
		}
	})

	t.Run("an inactive config's connection change clears the last use but leaves enforcement", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, createInput(false))
		result, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{SearchBase: ptr("dc=other")})
		if err != nil || result.SsoEnforcementDisabled || f.enforcement.calls != 0 || f.stored(t).HasBeenUsed() {
			t.Fatalf("got %+v, %v", result, err)
		}
	})

	t.Run("changes the connection of an org that enforces SSO for an actor with SSO edit", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, createInput(true))
		f.orgs.ssoEnforced = true
		if _, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{BindPass: ptr("rotated")}); err != nil || f.enforcement.calls != 1 {
			t.Fatalf("got %v, %d", err, f.enforcement.calls)
		}
	})

	refusals := []struct {
		name    string
		active  bool
		arrange func(*fixture)
		in      UpdateInput
		status  int
		message string
		binds   bool
	}{
		{"a service account that no longer binds", true, func(f *fixture) { f.directory.down = true }, UpdateInput{BindPass: ptr("wrong")},
			http.StatusBadRequest, "Failed to establish connection to LDAP directory. Please verify that your credentials are correct.", true},
		{"an org whose plan has no LDAP", true, func(f *fixture) { f.license.features = map[string]any{} }, UpdateInput{URL: ptr("ldaps://x.example.com")},
			http.StatusBadRequest, "Failed to update LDAP configuration due to plan restriction. Upgrade plan to update LDAP configuration.", false},
		{"an actor who cannot edit LDAP settings", true, func(f *fixture) { f.permission.denied[ActionEdit] = true }, UpdateInput{URL: ptr("ldaps://x.example.com")},
			http.StatusForbidden, "not allowed", false},
		{"activating while Google OAuth is enforced", false, func(f *fixture) { f.orgs.googleEnforced = true }, UpdateInput{IsActive: ptr(true)},
			http.StatusBadRequest, "", false},
		{"activating while another SSO method is active", false, func(f *fixture) {
			f.methods.active = []ssomodels.ActiveMethod{{Method: ssomodels.ProviderSAML}}
		}, UpdateInput{IsActive: ptr(true)}, http.StatusConflict,
			"Cannot activate LDAP SSO because SAML SSO is active for this organization. Deactivate SAML SSO first.", false},
		{"a connection change of an org that enforces SSO without SSO edit", true, func(f *fixture) {
			f.orgs.ssoEnforced = true
			f.permission.ssoEditDenied = true
		}, UpdateInput{URL: ptr("ldaps://x.example.com")}, http.StatusForbidden, "sso edit not allowed", false},
		{"a new server URL the instance will not connect to", true, func(f *fixture) { f.directory.refusedURLs = []string{"ldap://10.0.0.1"} },
			UpdateInput{URL: ptr("ldap://10.0.0.1")}, http.StatusBadRequest, "Local IPs not allowed as URL", false},
		{"a client certificate without its key", true, func(*fixture) {}, UpdateInput{ClientCertificate: ptr("cert")},
			http.StatusBadRequest, "clientCertificate and clientKeyCertificate must be provided together for mTLS.", false},
	}
	for _, c := range refusals {
		t.Run("refuses "+c.name+" and keeps the stored config", func(t *testing.T) {
			f := newFixture(t)
			before := f.seed(t, createInput(c.active)).Record()
			c.arrange(f)
			_, err := f.svc.UpdateConfig(t.Context(), f.actor, &c.in)
			assertRefused(t, err, c.status, c.message)
			after := f.stored(t).Record()
			if after.URL != before.URL || after.IsActive != before.IsActive || string(after.EncryptedLdapBindPass) != string(before.EncryptedLdapBindPass) ||
				after.LastUsed == nil || after.EncryptedLdapClientCertificate != nil || f.enforcement.calls != 0 || (len(f.directory.bound) > 0) != c.binds {
				t.Fatalf("a refused update changed state: %+v, bound %d", after, len(f.directory.bound))
			}
		})
	}

	t.Run("Google enforcement refuses activation before the config is looked up", func(t *testing.T) {
		f := newFixture(t)
		f.orgs.googleEnforced = true
		_, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{IsActive: ptr(true)})
		assertRefused(t, err, http.StatusBadRequest, "")
	})

	t.Run("answers not found when the org has no config", func(t *testing.T) {
		f := newFixture(t)
		_, err := f.svc.UpdateConfig(t.Context(), f.actor, &UpdateInput{URL: ptr("ldaps://x.example.com")})
		assertRefused(t, err, http.StatusNotFound, "LDAP configuration for organization with ID '"+f.actor.OrgID.String()+"' not found")
	})
}

func TestDeleteConfig(t *testing.T) {
	t.Run("deletes the active config and turns enforcement off", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, createInput(true))
		result, err := f.svc.DeleteConfig(t.Context(), f.actor)
		if err != nil || result.OrganizationName != "Acme" || f.stored(t) != nil || f.enforcement.calls != 1 {
			t.Fatalf("got %+v, %v", result, err)
		}
	})
	t.Run("leaves another method's enforcement when the deleted config was inactive", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, createInput(false))
		f.orgs.ssoEnforced = true
		f.permission.ssoEditDenied = true
		if _, err := f.svc.DeleteConfig(t.Context(), f.actor); err != nil || f.enforcement.calls != 0 || f.stored(t) != nil {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("requires SSO edit to delete the active config of an org that enforces SSO", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, createInput(true))
		f.orgs.ssoEnforced = true
		f.permission.ssoEditDenied = true
		_, err := f.svc.DeleteConfig(t.Context(), f.actor)
		assertRefused(t, err, http.StatusForbidden, "sso edit not allowed")
		if f.stored(t) == nil || f.enforcement.calls != 0 {
			t.Fatal("a refused delete changed state")
		}
	})
	t.Run("answers not found when the org has no config", func(t *testing.T) {
		f := newFixture(t)
		_, err := f.svc.DeleteConfig(t.Context(), f.actor)
		assertRefused(t, err, http.StatusNotFound, "LDAP configuration for organization with ID '"+f.actor.OrgID.String()+"' not found")
	})
	t.Run("refuses an actor who cannot delete LDAP settings", func(t *testing.T) {
		f := newFixture(t)
		f.seed(t, createInput(true))
		f.permission.denied[ActionDelete] = true
		_, err := f.svc.DeleteConfig(t.Context(), f.actor)
		assertRefused(t, err, http.StatusForbidden, "")
		if f.stored(t) == nil {
			t.Fatal("a refused delete removed the config")
		}
	})
}

func TestGroupMaps(t *testing.T) {
	admins := Group{ID: uuid.New(), Name: "Admins", Slug: "admins"}
	arrange := func(t *testing.T) (*fixture, uuid.UUID) {
		f := newFixture(t)
		config := f.seed(t, createInput(true))
		f.groups.owned, f.groups.all = []Group{admins}, []Group{admins}
		f.directory.groups = []DirectoryGroup{{DN: "cn=Directory Admins,ou=groups", CN: "Directory Admins"}}
		return f, config.ID()
	}
	create := func(f *fixture, configID uuid.UUID) (*GroupMapResult, error) {
		return f.svc.CreateGroupMap(context.Background(), f.actor, &CreateGroupMapInput{LdapConfigID: configID, LdapGroupCN: "directory admins", GroupSlug: "admins"})
	}
	count := func(t *testing.T, f *fixture, configID uuid.UUID) int {
		t.Helper()
		n, err := f.store.CountGroupMaps(t.Context(), configID, pgtx.Primary)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}

	t.Run("maps the directory's spelling of the CN to the org's group, lists it and deletes it", func(t *testing.T) {
		f, configID := arrange(t)
		result, err := create(f, configID)
		if err != nil || result.GroupMap.LdapGroupCN != "Directory Admins" || result.GroupMap.GroupID != admins.ID ||
			result.GroupSlug != "admins" || result.OrganizationName != "Acme" {
			t.Fatalf("got %+v, %v", result, err)
		}
		if !slices.Equal(f.directory.searches, []string{"ou=groups (cn=directory admins)"}) {
			t.Fatalf("searched %v", f.directory.searches)
		}
		views, err := f.svc.ListGroupMaps(t.Context(), f.actor, configID)
		if err != nil || len(views) != 1 || views[0].Group != admins || views[0].LdapGroupCN != "Directory Admins" {
			t.Fatalf("got %+v, %v", views, err)
		}

		_, err = create(f, configID)
		assertRefused(t, err, http.StatusConflict, "LDAP group 'Directory Admins' is already mapped to group 'admins'.")

		f.groups.all = nil
		if views, err := f.svc.ListGroupMaps(t.Context(), f.actor, configID); err != nil || len(views) != 0 {
			t.Fatalf("a map whose group is gone was listed: %+v, %v", views, err)
		}

		_, err = f.svc.DeleteGroupMap(t.Context(), f.actor, configID, uuid.New())
		assertRefused(t, err, http.StatusNotFound, "")
		deleted, err := f.svc.DeleteGroupMap(t.Context(), f.actor, configID, result.GroupMap.ID)
		if err != nil || deleted.GroupSlug != "admins" || deleted.OrganizationName != "Acme" || count(t, f, configID) != 0 {
			t.Fatalf("got %+v, %v", deleted, err)
		}
	})

	refusals := []struct {
		name    string
		arrange func(*fixture)
		status  int
		message string
	}{
		{"a CN the directory does not have", func(f *fixture) { f.directory.groups = nil }, http.StatusNotFound, "Failed to find LDAP Group CN"},
		{"a group the org links from its root rather than owns", func(f *fixture) { f.groups.owned = nil }, http.StatusNotFound, ""},
		{"an org whose plan has no LDAP", func(f *fixture) { f.license.features = map[string]any{} }, http.StatusBadRequest,
			"Failed to create LDAP group map due to plan restriction. Upgrade plan to create LDAP group map."},
		{"an actor who cannot create LDAP settings", func(f *fixture) { f.permission.denied[ActionCreate] = true }, http.StatusForbidden, ""},
		{"CNs that differ only by case", func(f *fixture) {
			f.directory.groups = []DirectoryGroup{{CN: "Directory Admins"}, {CN: "DIRECTORY ADMINS"}}
		}, http.StatusBadRequest, ""},
	}
	for _, c := range refusals {
		t.Run("refuses "+c.name+" and maps nothing", func(t *testing.T) {
			f, configID := arrange(t)
			c.arrange(f)
			_, err := create(f, configID)
			assertRefused(t, err, c.status, c.message)
			if count(t, f, configID) != 0 {
				t.Fatal("a refused mapping was stored")
			}
		})
	}

	t.Run("refuses a config with no group search base", func(t *testing.T) {
		f := newFixture(t)
		in := createInput(true)
		in.Settings.GroupSearchBase = ""
		config := f.seed(t, in)
		_, err := create(f, config.ID())
		assertRefused(t, err, http.StatusBadRequest, "Configure a group search base in your LDAP configuration in order to proceed.")
		if len(f.directory.searches) != 0 {
			t.Fatal("searched a directory without a group search base")
		}
	})

	t.Run("answers not found for another org's config", func(t *testing.T) {
		f, configID := arrange(t)
		stranger := &auth.Identity{OrgID: uuid.New()}
		_, err := f.svc.CreateGroupMap(t.Context(), stranger, &CreateGroupMapInput{LdapConfigID: configID, LdapGroupCN: "x", GroupSlug: "admins"})
		assertRefused(t, err, http.StatusNotFound, "Failed to find organization LDAP data in organization with ID '"+stranger.OrgID.String()+"'")
		_, err = f.svc.ListGroupMaps(t.Context(), stranger, configID)
		assertRefused(t, err, http.StatusNotFound, "Failed to find organization LDAP data with ID '"+configID.String()+"' in organization with ID "+stranger.OrgID.String())
		_, err = f.svc.DeleteGroupMap(t.Context(), stranger, configID, uuid.New())
		assertRefused(t, err, http.StatusNotFound, "")
	})

	t.Run("the plan caps the group mappings of a config", func(t *testing.T) {
		f, configID := arrange(t)
		f.license.features = map[string]any{"ldap": true, "platformLdapGroupMapsPerConfigLimit": 1}
		if _, err := create(f, configID); err != nil {
			t.Fatal(err)
		}
		f.directory.groups = []DirectoryGroup{{CN: "Devs"}}
		_, err := f.svc.CreateGroupMap(t.Context(), f.actor, &CreateGroupMapInput{LdapConfigID: configID, LdapGroupCN: "Devs", GroupSlug: "admins"})
		var appErr *errutil.Error
		if !errors.As(err, &appErr) || appErr.Message != "This LDAP configuration already has the maximum of 1 group mappings. Delete group mappings you no longer use before creating another." {
			t.Fatalf("got %v", err)
		}
		if count(t, f, configID) != 1 {
			t.Fatal("a mapping past the cap was stored")
		}
	})
}

func TestTestConnection(t *testing.T) {
	server := Server{URL: serverURL, BindDN: "cn=admin", BindPass: "secret"}
	t.Run("connects to a public address", func(t *testing.T) {
		f := newFixture(t)
		if ok, err := f.svc.TestConnection(t.Context(), f.actor, &TestConnectionInput{Server: server}); err != nil || !ok || len(f.directory.bound) != 1 {
			t.Fatalf("got %v, %v", ok, err)
		}
	})
	t.Run("returns false without connecting when the hostname does not resolve", func(t *testing.T) {
		f := newFixture(t)
		f.directory.unresolvedURLs = []string{serverURL}
		if ok, err := f.svc.TestConnection(t.Context(), f.actor, &TestConnectionInput{Server: server}); err != nil || ok || len(f.directory.bound) != 0 {
			t.Fatalf("got %v, %v", ok, err)
		}
	})
	refusals := []struct {
		name    string
		arrange func(*fixture, *Server)
		status  int
		message string
	}{
		{"a private address", func(f *fixture, _ *Server) { f.directory.refusedURLs = []string{serverURL} }, http.StatusBadRequest, "Local IPs not allowed as URL"},
		{"a client certificate without its key", func(_ *fixture, s *Server) { s.ClientCertificate = "cert" }, http.StatusBadRequest,
			"clientCertificate and clientKeyCertificate must be provided together for mTLS."},
		{"an org whose plan has no LDAP", func(f *fixture, _ *Server) { f.license.features = map[string]any{} }, http.StatusBadRequest,
			"Failed to test LDAP connection due to plan restriction. Upgrade plan to test the LDAP connection."},
		{"an actor who cannot create LDAP settings", func(f *fixture, _ *Server) { f.permission.denied[ActionCreate] = true }, http.StatusForbidden, ""},
	}
	for _, c := range refusals {
		t.Run("refuses "+c.name+" without connecting", func(t *testing.T) {
			f := newFixture(t)
			in := &TestConnectionInput{Server: server}
			c.arrange(f, &in.Server)
			_, err := f.svc.TestConnection(t.Context(), f.actor, in)
			assertRefused(t, err, c.status, c.message)
			if len(f.directory.bound) != 0 {
				t.Fatal("connected for a refused test")
			}
		})
	}
}
