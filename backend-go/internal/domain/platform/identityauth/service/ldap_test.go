package service_test

import (
	"context"
	"errors"
	"net/http"
	"reflect"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ldapDirectory is an LDAP server with one user, and the auth templates of the organization.
type ldapDirectory struct {
	connects   bool
	connectErr error
	tested     []service.LDAPServer

	user    map[string]any
	bindErr error
	binds   []service.LDAPBind

	template *service.LDAPTemplate
	links    []service.LDAPTemplateLink
	read     func(templateID uuid.UUID, updatedAt time.Time)
}

func (d *ldapDirectory) TestConnection(_ context.Context, server service.LDAPServer) (bool, error) {
	d.tested = append(d.tested, server)
	return d.connects, d.connectErr
}

func (d *ldapDirectory) Authenticate(_ context.Context, bind *service.LDAPBind) (map[string]any, error) {
	d.binds = append(d.binds, *bind)
	return d.user, d.bindErr
}

func (d *ldapDirectory) ResolveForLink(_ context.Context, _ *auth.Identity, link service.LDAPTemplateLink) (*service.LDAPTemplate, error) {
	d.links = append(d.links, link)
	if d.template == nil || d.template.ID != link.TemplateID {
		return nil, errutil.NotFound("LDAP auth template not found")
	}
	d.read(link.TemplateID, d.template.UpdatedAt)
	return d.template, nil
}

type lockouts struct {
	states  map[service.LockoutKey]mi.LockoutState
	expiry  int64
	lockErr error
}

func (l *lockouts) Find(_ context.Context, key service.LockoutKey) (*mi.LockoutState, error) {
	state, ok := l.states[key]
	if !ok {
		return nil, nil //nolint:nilnil // see service.Lockouts
	}
	return &state, nil
}

func (l *lockouts) Save(_ context.Context, key service.LockoutKey, state mi.LockoutState, expirySeconds int64) error {
	l.states[key], l.expiry = state, expirySeconds
	return nil
}

func (l *lockouts) Clear(_ context.Context, key service.LockoutKey) error {
	delete(l.states, key)
	return nil
}

func (l *lockouts) ClearForAuthMethod(_ context.Context, identityID string, method auth.IdentityAuthMethod) (int, error) {
	cleared := 0
	for key, state := range l.states {
		if key.IdentityID == identityID && key.AuthMethod == method {
			delete(l.states, key)
			if state.LockedOut {
				cleared++
			}
		}
	}
	return cleared, nil
}

func (l *lockouts) WithLock(ctx context.Context, _ service.LockoutKey, work func(context.Context) error) error {
	if l.lockErr != nil {
		return l.lockErr
	}
	return work(ctx)
}

func ldapAttachInput(w *world) *service.LDAPAttachInput {
	return &service.LDAPAttachInput{
		IdentityID: w.identity.ID(),
		URL:        "ldaps://ldap.example.com", BindDN: "cn=admin,dc=example,dc=com", BindPass: "bind-secret",
		SearchBase: "dc=example,dc=com", SearchFilter: "(uid={{username}})",
		Lockout: mi.LockoutPolicyRecord{Enabled: true, Threshold: 3, DurationSeconds: 300, CounterResetSeconds: 30},
		Policy: service.PolicyInput{
			TTL: ptr(int64(3600)), MaxTTL: ptr(int64(7200)), NumUsesLimit: ptr(int64(0)), TrustedIPs: []string{"0.0.0.0/0", "::/0"},
		},
	}
}

func mustAttachLDAP(t *testing.T, w *world, in *service.LDAPAttachInput) *models.LDAPAuth {
	t.Helper()
	config, err := w.svc.AttachLDAP(t.Context(), w.actor, in)
	if err != nil {
		t.Fatalf("AttachLDAP: %v", err)
	}
	w.directory.tested, w.events = nil, nil
	return config.Auth
}

func (w *world) storedLDAP(t *testing.T) *models.LDAPAuth {
	t.Helper()
	stored, err := w.ldap.FindByIdentityID(t.Context(), w.identity.ID(), pgtx.Primary)
	if err != nil {
		t.Fatalf("FindByIdentityID: %v", err)
	}
	return stored
}

func ldapTemplate() *service.LDAPTemplate {
	return &service.LDAPTemplate{
		ID: uuid.New(), Name: "corp", URL: "ldaps://corp.example.com", BindDN: "cn=svc,dc=corp", BindPass: "template-secret",
		SearchBase: "dc=corp", CACert: "template-ca",
	}
}

func TestAttachLDAP(t *testing.T) {
	t.Run("stores the connection encrypted after testing it", func(t *testing.T) {
		w := newWorld(t)
		in := ldapAttachInput(w)
		in.CACert = "ca-pem"
		in.AllowedFields = []models.LDAPAllowedField{{Key: "memberOf", Value: "admins"}}
		config, err := w.svc.AttachLDAP(t.Context(), w.actor, in)
		if err != nil {
			t.Fatalf("AttachLDAP: %v", err)
		}
		rec := config.Auth.Record()
		if rec.URL != in.URL || rec.SearchBase != in.SearchBase || rec.SearchFilter != in.SearchFilter ||
			string(rec.EncryptedBindDN) != "enc:"+in.BindDN || string(rec.EncryptedBindPass) != "enc:bind-secret" ||
			string(rec.EncryptedCACertificate) != "enc:ca-pem" || rec.TemplateID != nil || rec.Lockout != in.Lockout ||
			!reflect.DeepEqual(rec.AllowedFields, in.AllowedFields) {
			t.Fatalf("stored = %+v", rec)
		}
		want := service.LDAPServer{URL: in.URL, BindDN: in.BindDN, BindPass: in.BindPass, CACert: "ca-pem"}
		if len(w.directory.tested) != 1 || w.directory.tested[0] != want {
			t.Fatalf("tested = %+v", w.directory.tested)
		}
		if w.storedLDAP(t) == nil || len(w.events) != 1 {
			t.Fatalf("stored=%v events=%d", w.storedLDAP(t), len(w.events))
		}
		if last := w.checks[len(w.checks)-1]; last.Action != service.ActionEditAuth {
			t.Fatalf("attach checked %q", last.Action)
		}
	})

	t.Run("a config without a CA certificate or allowed fields stores neither", func(t *testing.T) {
		w := newWorld(t)
		rec := mustAttachLDAP(t, w, ldapAttachInput(w)).Record()
		if rec.EncryptedCACertificate != nil || rec.AllowedFields != nil {
			t.Fatalf("stored = %+v", rec)
		}
	})

	t.Run("a template supplies the connection", func(t *testing.T) {
		w := newWorld(t)
		w.directory.template = ldapTemplate()
		in := ldapAttachInput(w)
		in.TemplateID = &w.directory.template.ID
		config, err := w.svc.AttachLDAP(t.Context(), w.actor, in)
		if err != nil {
			t.Fatalf("AttachLDAP: %v", err)
		}
		rec := config.Auth.Record()
		if rec.URL != "ldaps://corp.example.com" || rec.SearchBase != "dc=corp" || string(rec.EncryptedBindDN) != "enc:cn=svc,dc=corp" ||
			string(rec.EncryptedBindPass) != "enc:template-secret" || string(rec.EncryptedCACertificate) != "enc:template-ca" ||
			rec.TemplateID == nil || *rec.TemplateID != w.directory.template.ID {
			t.Fatalf("stored = %+v", rec)
		}
		if w.directory.links[0].AlreadyLinked || w.directory.links[0].OrgID != w.identity.OrgID() {
			t.Fatalf("link = %+v", w.directory.links[0])
		}
	})

	rejections := []struct {
		name    string
		arrange func(w *world, in *service.LDAPAttachInput)
		status  int
		message string
	}{
		{"an incomplete template", func(w *world, in *service.LDAPAttachInput) {
			w.directory.template = ldapTemplate()
			w.directory.template.BindPass = ""
			in.TemplateID = &w.directory.template.ID
		}, http.StatusBadRequest, "LDAP auth template 'corp' is missing a bind DN, bind password, search base, or URL. Update the template before attaching it to an identity."},
		{"an unknown template", func(_ *world, in *service.LDAPAttachInput) { in.TemplateID = ptr(uuid.New()) },
			http.StatusNotFound, "LDAP auth template not found"},
		{"a missing bind password", func(_ *world, in *service.LDAPAttachInput) { in.BindPass = "" },
			http.StatusBadRequest, "Invalid request. Missing bind DN, bind pass, search base, or URL."},
		{"a missing URL", func(_ *world, in *service.LDAPAttachInput) { in.URL = "" },
			http.StatusBadRequest, "Invalid request. Missing bind DN, bind pass, search base, or URL."},
		{"a server that refuses the bind account", func(w *world, _ *service.LDAPAttachInput) { w.directory.connects = false },
			http.StatusBadRequest, "Failed to connect to LDAP server. Please ensure that the LDAP server is running and your credentials are correct."},
		{"a server setting the client refuses", func(w *world, _ *service.LDAPAttachInput) {
			w.directory.connectErr = errutil.BadRequest("Invalid CA Certificate. Expected a PEM-encoded X.509 certificate.")
		}, http.StatusBadRequest, "Invalid CA Certificate. Expected a PEM-encoded X.509 certificate."},
		{"a plan without LDAP", func(w *world, _ *service.LDAPAttachInput) { w.ldapPlan = false },
			http.StatusBadRequest, "Failed to add LDAP Auth to identity due to plan restriction. Upgrade plan to add LDAP Auth."},
		{"a refused permission", func(w *world, _ *service.LDAPAttachInput) { w.denyManage = errutil.Forbidden("no") },
			http.StatusForbidden, "no"},
		{"a TTL above the max TTL", func(_ *world, in *service.LDAPAttachInput) { in.Policy.TTL = ptr(int64(9000)) },
			http.StatusBadRequest, "Access token TTL cannot be greater than max TTL"},
	}
	for _, tc := range rejections {
		t.Run(tc.name+" is refused and nothing is stored", func(t *testing.T) {
			w := newWorld(t)
			in := ldapAttachInput(w)
			tc.arrange(w, in)
			_, err := w.svc.AttachLDAP(t.Context(), w.actor, in)
			assertError(t, err, tc.status, tc.message)
			if w.storedLDAP(t) != nil || len(w.events) != 0 {
				t.Fatal("config stored by a refused attach")
			}
		})
	}

	t.Run("the plan is checked before the connection is tested", func(t *testing.T) {
		w := newWorld(t)
		w.ldapPlan = false
		_, _ = w.svc.AttachLDAP(t.Context(), w.actor, ldapAttachInput(w))
		if len(w.directory.tested) != 0 {
			t.Fatal("connection tested for a plan without LDAP")
		}
	})

	t.Run("a second config is refused and the first is kept", func(t *testing.T) {
		w := newWorld(t)
		first := mustAttachLDAP(t, w, ldapAttachInput(w))
		in := ldapAttachInput(w)
		in.URL = "ldaps://other.example.com"
		_, err := w.svc.AttachLDAP(t.Context(), w.actor, in)
		assertError(t, err, http.StatusBadRequest, "Failed to add LDAP Auth to already configured identity")
		if !reflect.DeepEqual(w.storedLDAP(t).Record(), first.Record()) {
			t.Fatal("config changed by a refused attach")
		}
	})
}

func TestUpdateLDAP(t *testing.T) {
	update := func(w *world) *service.LDAPUpdateInput {
		return &service.LDAPUpdateInput{IdentityID: w.identity.ID()}
	}

	t.Run("an update that names nothing keeps the config and retests the stored connection", func(t *testing.T) {
		w := newWorld(t)
		before := mustAttachLDAP(t, w, ldapAttachInput(w)).Record()
		config, err := w.svc.UpdateLDAP(t.Context(), w.actor, update(w))
		if err != nil {
			t.Fatalf("UpdateLDAP: %v", err)
		}
		if !reflect.DeepEqual(config.Auth.Record().LDAPSettings, before.LDAPSettings) {
			t.Fatalf("settings = %+v, want %+v", config.Auth.Record().LDAPSettings, before.LDAPSettings)
		}
		want := service.LDAPServer{URL: before.URL, BindDN: "cn=admin,dc=example,dc=com", BindPass: "bind-secret"}
		if len(w.directory.tested) != 1 || w.directory.tested[0] != want {
			t.Fatalf("tested = %+v", w.directory.tested)
		}
	})

	t.Run("changes the filter, allowed fields and lockout", func(t *testing.T) {
		w := newWorld(t)
		mustAttachLDAP(t, w, ldapAttachInput(w))
		in := update(w)
		in.SearchFilter = ptr("(cn={{username}})")
		in.AllowedFields = []models.LDAPAllowedField{{Key: "ou", Value: "eng,ops"}}
		in.Lockout = service.LDAPLockoutInput{Enabled: ptr(false), Threshold: ptr(10)}
		in.Policy.TTL = ptr(int64(60))
		config, err := w.svc.UpdateLDAP(t.Context(), w.actor, in)
		if err != nil {
			t.Fatalf("UpdateLDAP: %v", err)
		}
		rec := config.Auth.Record()
		wantLockout := mi.LockoutPolicyRecord{Enabled: false, Threshold: 10, DurationSeconds: 300, CounterResetSeconds: 30}
		if rec.SearchFilter != "(cn={{username}})" || !reflect.DeepEqual(rec.AllowedFields, in.AllowedFields) ||
			rec.Lockout != wantLockout || rec.Policy.TTL != 60 {
			t.Fatalf("stored = %+v", rec)
		}
	})

	t.Run("moves to another server with its bind password", func(t *testing.T) {
		w := newWorld(t)
		mustAttachLDAP(t, w, ldapAttachInput(w))
		in := update(w)
		in.URL, in.BindPass = "ldaps://new.example.com", "new-secret"
		config, err := w.svc.UpdateLDAP(t.Context(), w.actor, in)
		if err != nil {
			t.Fatalf("UpdateLDAP: %v", err)
		}
		rec := config.Auth.Record()
		if rec.URL != "ldaps://new.example.com" || string(rec.EncryptedBindPass) != "enc:new-secret" ||
			string(rec.EncryptedBindDN) != "enc:cn=admin,dc=example,dc=com" {
			t.Fatalf("stored = %+v", rec)
		}
		want := service.LDAPServer{URL: "ldaps://new.example.com", BindDN: "cn=admin,dc=example,dc=com", BindPass: "new-secret"}
		if w.directory.tested[0] != want {
			t.Fatalf("tested = %+v", w.directory.tested)
		}
	})

	t.Run("links a template, and naming none unlinks it", func(t *testing.T) {
		w := newWorld(t)
		mustAttachLDAP(t, w, ldapAttachInput(w))
		w.directory.template = ldapTemplate()
		in := update(w)
		in.TemplateID = &w.directory.template.ID
		config, err := w.svc.UpdateLDAP(t.Context(), w.actor, in)
		if err != nil {
			t.Fatalf("UpdateLDAP: %v", err)
		}
		rec := config.Auth.Record()
		if rec.URL != "ldaps://corp.example.com" || string(rec.EncryptedBindPass) != "enc:template-secret" ||
			string(rec.EncryptedCACertificate) != "enc:template-ca" || rec.TemplateID == nil {
			t.Fatalf("linked = %+v", rec)
		}
		if w.directory.links[0].AlreadyLinked {
			t.Fatal("a new link was treated as already linked")
		}

		if _, err = w.svc.UpdateLDAP(t.Context(), w.actor, in); err != nil {
			t.Fatalf("UpdateLDAP resend: %v", err)
		}
		if !w.directory.links[1].AlreadyLinked {
			t.Fatal("a resent template was not treated as already linked")
		}

		config, err = w.svc.UpdateLDAP(t.Context(), w.actor, update(w))
		if err != nil {
			t.Fatalf("UpdateLDAP unlink: %v", err)
		}
		if rec := config.Auth.Record(); rec.TemplateID != nil || rec.URL != "ldaps://corp.example.com" {
			t.Fatalf("unlinked = %+v", rec)
		}
	})

	rejections := []struct {
		name    string
		arrange func(w *world, in *service.LDAPUpdateInput)
		status  int
		message string
	}{
		{"a new URL without a bind password", func(_ *world, in *service.LDAPUpdateInput) { in.URL = "ldaps://new.example.com" },
			http.StatusBadRequest, "Changing the LDAP URL requires supplying bindPass, because the stored bind password cannot be read back. Send the bind password for the new server with this change."},
		{"a template for another server that stores no bind password", func(w *world, in *service.LDAPUpdateInput) {
			w.directory.template = ldapTemplate()
			w.directory.template.BindPass = ""
			in.TemplateID = &w.directory.template.ID
		}, http.StatusBadRequest, "LDAP auth template 'corp' has no bind password stored, so it cannot move this identity to a different LDAP URL. Add a bind password to the template first."},
		{"a server that refuses the bind account", func(w *world, _ *service.LDAPUpdateInput) { w.directory.connects = false },
			http.StatusBadRequest, "Failed to connect to LDAP server. Please ensure that the LDAP server is running and your credentials are correct."},
		{"a plan without LDAP", func(w *world, _ *service.LDAPUpdateInput) { w.ldapPlan = false },
			http.StatusBadRequest, "Failed to update LDAP Auth due to plan restriction. Upgrade plan to update LDAP Auth."},
		{"a refused permission", func(w *world, _ *service.LDAPUpdateInput) { w.denyManage = errutil.Forbidden("no") },
			http.StatusForbidden, "no"},
	}
	for _, tc := range rejections {
		t.Run(tc.name+" is refused and the config is unchanged", func(t *testing.T) {
			w := newWorld(t)
			before := mustAttachLDAP(t, w, ldapAttachInput(w)).Record()
			in := update(w)
			in.SearchFilter = ptr("(cn={{username}})")
			tc.arrange(w, in)
			_, err := w.svc.UpdateLDAP(t.Context(), w.actor, in)
			assertError(t, err, tc.status, tc.message)
			if !reflect.DeepEqual(w.storedLDAP(t).Record(), before) || len(w.events) != 0 {
				t.Fatal("config changed by a refused update")
			}
		})
	}

	t.Run("an identity without LDAP Auth is not found", func(t *testing.T) {
		w := newWorld(t)
		_, err := w.svc.UpdateLDAP(t.Context(), w.actor, update(w))
		assertError(t, err, http.StatusNotFound, "The identity does not have LDAP Auth attached")
	})
}

func TestGetLDAP(t *testing.T) {
	t.Run("returns the bind DN and CA certificate in the clear", func(t *testing.T) {
		w := newWorld(t)
		in := ldapAttachInput(w)
		in.CACert = "ca-pem"
		mustAttachLDAP(t, w, in)
		config, err := w.svc.GetLDAP(t.Context(), w.actor, in.IdentityID)
		if err != nil || config.BindDN != in.BindDN || config.CACert != "ca-pem" || config.OrgID != w.identity.OrgID() {
			t.Fatalf("GetLDAP = %+v, %v", config, err)
		}
		if last := w.checks[len(w.checks)-1]; last.Action != service.ActionRead {
			t.Fatalf("get checked %q", last.Action)
		}
	})

	t.Run("an identity without LDAP Auth is refused", func(t *testing.T) {
		w := newWorld(t)
		_, err := w.svc.GetLDAP(t.Context(), w.actor, w.identity.ID())
		assertError(t, err, http.StatusBadRequest, "The identity does not have LDAP Auth attached")
	})
}

func TestRevokeLDAP(t *testing.T) {
	t.Run("removes the config, its tokens and marks them revoked", func(t *testing.T) {
		w := newWorld(t)
		mustAttachLDAP(t, w, ldapAttachInput(w))
		config, err := w.svc.RevokeLDAP(t.Context(), w.actor, w.identity.ID())
		if err != nil || config.Auth.IdentityID() != w.identity.ID() {
			t.Fatalf("RevokeLDAP = %+v, %v", config, err)
		}
		if w.storedLDAP(t) != nil || len(w.revocations) != 1 || w.revocations[0] != auth.IdentityAuthMethodLDAP {
			t.Fatalf("stored=%v revocations=%v", w.storedLDAP(t), w.revocations)
		}
		if last := w.checks[len(w.checks)-1]; last.Action != service.ActionRevokeAuth {
			t.Fatalf("revoke checked %q", last.Action)
		}
	})

	t.Run("an identity without LDAP Auth is refused", func(t *testing.T) {
		w := newWorld(t)
		_, err := w.svc.RevokeLDAP(t.Context(), w.actor, w.identity.ID())
		assertError(t, err, http.StatusBadRequest, "The identity does not have LDAP Auth attached")
	})

	t.Run("a refused permission leaves the config", func(t *testing.T) {
		w := newWorld(t)
		mustAttachLDAP(t, w, ldapAttachInput(w))
		w.denyManage = errutil.Forbidden("no")
		_, err := w.svc.RevokeLDAP(t.Context(), w.actor, w.identity.ID())
		assertError(t, err, http.StatusForbidden, "no")
		if w.storedLDAP(t) == nil || len(w.revocations) != 0 {
			t.Fatal("config removed by a refused revoke")
		}
	})
}

func TestLoginLDAP(t *testing.T) {
	const typed = "typed-by-the-user"
	signIn := func(w *world, username string) (*service.LDAPLogin, error) {
		return w.svc.LoginLDAP(t.Context(), &service.LDAPLoginInput{
			IdentityID: w.identity.ID(), Username: username, Password: typed,
		})
	}
	key := func(w *world, slug string) service.LockoutKey {
		return service.LockoutKey{IdentityID: w.identity.ID(), AuthMethod: auth.IdentityAuthMethodLDAP, Slug: slug}
	}
	arrange := func(t *testing.T, change func(in *service.LDAPAttachInput)) *world {
		w := newWorld(t)
		in := ldapAttachInput(w)
		if change != nil {
			change(in)
		}
		mustAttachLDAP(t, w, in)
		w.directory.user = map[string]any{"uid": "alice", "mail": "alice@example.com", "ou": "eng"}
		return w
	}

	t.Run("binds with the stored connection and issues a token", func(t *testing.T) {
		w := arrange(t, func(in *service.LDAPAttachInput) { in.CACert = "ca-pem" })
		issued, err := signIn(w, "alice")
		if err != nil {
			t.Fatalf("LoginLDAP: %v", err)
		}
		want := service.LDAPBind{
			Server:     service.LDAPServer{URL: "ldaps://ldap.example.com", BindDN: "cn=admin,dc=example,dc=com", BindPass: "bind-secret", CACert: "ca-pem"},
			SearchBase: "dc=example,dc=com", SearchFilter: "(uid={{username}})", Username: "alice", Password: typed,
		}
		if len(w.directory.binds) != 1 || w.directory.binds[0] != want {
			t.Fatalf("bind = %+v", w.directory.binds)
		}
		if issued.AccessToken == "" || issued.User["mail"] != "alice@example.com" || issued.TokenTTL != 3600 {
			t.Fatalf("issued = %+v", issued)
		}
		if w.verified == nil || w.verified.IdentityAuth != (mi.IdentityAuthDetails{}) {
			t.Fatalf("verified = %+v", w.verified)
		}
	})

	t.Run("a refused bind answers invalid credentials and is counted per username", func(t *testing.T) {
		w := arrange(t, nil)
		w.directory.bindErr = service.ErrLDAPBindRefused
		_, err := signIn(w, " Alice ")
		assertError(t, err, http.StatusUnauthorized, "Invalid credentials")
		if got := w.lockouts.states[key(w, "alice")]; got != (mi.LockoutState{FailedAttempts: 1}) || w.lockouts.expiry != 30 {
			t.Fatalf("lockout = %+v expiry=%d", got, w.lockouts.expiry)
		}
		if _, counted := w.lockouts.states[key(w, "bob")]; counted {
			t.Fatal("another username was counted")
		}
	})

	t.Run("the threshold locks the username, and a locked username is refused before binding", func(t *testing.T) {
		w := arrange(t, nil)
		w.directory.bindErr = service.ErrLDAPBindRefused
		for range 3 {
			_, err := signIn(w, "alice")
			assertError(t, err, http.StatusUnauthorized, "Invalid credentials")
		}
		if got := w.lockouts.states[key(w, "alice")]; !got.LockedOut || w.lockouts.expiry != 300 {
			t.Fatalf("lockout = %+v expiry=%d", got, w.lockouts.expiry)
		}
		w.directory.bindErr, w.directory.binds = nil, nil
		_, err := signIn(w, "alice")
		assertError(t, err, http.StatusUnauthorized, "This identity auth method is temporarily locked, please try again later")
		if len(w.directory.binds) != 0 {
			t.Fatal("a locked username reached the directory")
		}
		if _, err := signIn(w, "bob"); err != nil {
			t.Fatalf("another username was locked: %v", err)
		}
	})

	t.Run("a login that succeeds clears the username's failures", func(t *testing.T) {
		w := arrange(t, nil)
		w.directory.bindErr = service.ErrLDAPBindRefused
		_, _ = signIn(w, "alice")
		w.directory.bindErr = nil
		if _, err := signIn(w, "alice"); err != nil {
			t.Fatalf("LoginLDAP: %v", err)
		}
		if len(w.lockouts.states) != 0 {
			t.Fatalf("lockouts = %+v", w.lockouts.states)
		}
	})

	t.Run("a disabled lockout counts nothing", func(t *testing.T) {
		w := arrange(t, func(in *service.LDAPAttachInput) { in.Lockout.Enabled = false })
		w.directory.bindErr = service.ErrLDAPBindRefused
		_, err := signIn(w, "alice")
		assertError(t, err, http.StatusUnauthorized, "Invalid credentials")
		if len(w.lockouts.states) != 0 {
			t.Fatalf("lockouts = %+v", w.lockouts.states)
		}
	})

	t.Run("a lockout lock that cannot be taken is the answer, and nothing is counted", func(t *testing.T) {
		w := arrange(t, nil)
		w.directory.bindErr = service.ErrLDAPBindRefused
		w.lockouts.lockErr = errutil.RateLimit("Failed to acquire lock: rate limit exceeded")
		_, err := signIn(w, "alice")
		assertError(t, err, http.StatusTooManyRequests, "Failed to acquire lock: rate limit exceeded")
		if len(w.lockouts.states) != 0 {
			t.Fatalf("lockouts = %+v", w.lockouts.states)
		}
	})

	t.Run("a user without an allowed field is a refused bind", func(t *testing.T) {
		for _, fields := range [][]models.LDAPAllowedField{{{Key: "memberOf", Value: "admins"}}, {{Key: "ou", Value: "ops,sales"}}} {
			w := arrange(t, func(in *service.LDAPAttachInput) { in.AllowedFields = fields })
			_, err := signIn(w, "alice")
			assertError(t, err, http.StatusUnauthorized, "Invalid credentials")
			if w.lockouts.states[key(w, "alice")].FailedAttempts != 1 {
				t.Fatal("a refused user was not counted")
			}
		}
	})

	t.Run("a user with the allowed field logs in", func(t *testing.T) {
		w := arrange(t, func(in *service.LDAPAttachInput) {
			in.AllowedFields = []models.LDAPAllowedField{{Key: "ou", Value: "ops, eng"}}
		})
		if _, err := signIn(w, "alice"); err != nil {
			t.Fatalf("LoginLDAP: %v", err)
		}
	})

	t.Run("a directory failure that is not a refusal is passed on and not counted", func(t *testing.T) {
		w := arrange(t, nil)
		w.directory.bindErr = errors.New("connection reset")
		_, err := signIn(w, "alice")
		if err == nil || err.Error() != "connection reset" || len(w.lockouts.states) != 0 {
			t.Fatalf("err = %v lockouts = %+v", err, w.lockouts.states)
		}
	})

	t.Run("a plan without LDAP refuses after the bind", func(t *testing.T) {
		w := arrange(t, nil)
		w.ldapPlan = false
		_, err := signIn(w, "alice")
		assertError(t, err, http.StatusBadRequest, "Failed to login to identity due to plan restriction. Upgrade plan to login to use LDAP authentication.")
		if len(w.directory.binds) != 1 {
			t.Fatal("plan checked before the bind")
		}
	})

	t.Run("an unknown identity and a missing config are not found", func(t *testing.T) {
		w := newWorld(t)
		unknown := uuid.NewString()
		_, err := w.svc.LoginLDAP(t.Context(), &service.LDAPLoginInput{IdentityID: unknown, Username: "alice", Password: typed})
		assertError(t, err, http.StatusNotFound, "Identity with ID '"+unknown+"' not found")
		_, err = signIn(w, "alice")
		assertError(t, err, http.StatusNotFound, "LDAP auth with ID '"+w.identity.ID()+"' not found")
	})
}

func TestClearLDAPLockouts(t *testing.T) {
	t.Run("releases the locked usernames of LDAP Auth only", func(t *testing.T) {
		w := newWorld(t)
		mustAttachLDAP(t, w, ldapAttachInput(w))
		other := service.LockoutKey{IdentityID: w.identity.ID(), AuthMethod: auth.IdentityAuthMethodUniversal, Slug: "client"}
		w.lockouts.states[service.LockoutKey{IdentityID: w.identity.ID(), AuthMethod: auth.IdentityAuthMethodLDAP, Slug: "alice"}] = mi.LockoutState{LockedOut: true, FailedAttempts: 3}
		w.lockouts.states[other] = mi.LockoutState{LockedOut: true, FailedAttempts: 3}
		cleared, err := w.svc.ClearLDAPLockouts(t.Context(), w.actor, w.identity.ID())
		if err != nil || cleared.Deleted != 1 || cleared.OrgID != w.identity.OrgID() {
			t.Fatalf("ClearLDAPLockouts = %+v, %v", cleared, err)
		}
		if _, kept := w.lockouts.states[other]; !kept || len(w.lockouts.states) != 1 {
			t.Fatalf("lockouts = %+v", w.lockouts.states)
		}
		if last := w.checks[len(w.checks)-1]; last.Action != service.ActionEdit {
			t.Fatalf("clear checked %q", last.Action)
		}
	})

	t.Run("an identity without LDAP Auth is refused", func(t *testing.T) {
		w := newWorld(t)
		_, err := w.svc.ClearLDAPLockouts(t.Context(), w.actor, w.identity.ID())
		assertError(t, err, http.StatusBadRequest, "The identity does not have ldap auth")
	})

	t.Run("a refused permission keeps the lockouts", func(t *testing.T) {
		w := newWorld(t)
		mustAttachLDAP(t, w, ldapAttachInput(w))
		locked := service.LockoutKey{IdentityID: w.identity.ID(), AuthMethod: auth.IdentityAuthMethodLDAP, Slug: "alice"}
		w.lockouts.states[locked] = mi.LockoutState{LockedOut: true}
		w.denyAccess = errutil.Forbidden("no")
		_, err := w.svc.ClearLDAPLockouts(t.Context(), w.actor, w.identity.ID())
		assertError(t, err, http.StatusForbidden, "no")
		if !w.lockouts.states[locked].LockedOut {
			t.Fatal("lockout cleared by a refused request")
		}
	})
}
