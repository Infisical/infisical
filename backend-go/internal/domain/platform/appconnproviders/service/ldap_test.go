package service

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

func blockedDialer(t *testing.T, want string) func(context.Context, string, string) (net.Conn, error) {
	return func(_ context.Context, network, addr string) (net.Conn, error) {
		require.Equal(t, "tcp", network)
		require.Equal(t, want, addr)
		return nil, egress.ErrBlocked
	}
}

func ldapFields(t *testing.T, overrides map[string]any) map[string]json.RawMessage {
	values := map[string]any{"provider": "active-directory", "url": "ldaps://dc1.example.org", "dn": "CN=svc,DC=example,DC=org", "password": "secret-value"}
	for key, value := range overrides {
		if value == nil {
			delete(values, key)
			continue
		}
		values[key] = value
	}
	return rawCredentials(t, values)
}

func TestValidateLDAPCredentials_RejectsInvalidInput(t *testing.T) {
	lookups := &Lookups{deps: &LookupsDeps{Dial: func(context.Context, string, string) (net.Conn, error) {
		t.Fatal("invalid credentials must not dial")
		return nil, nil
	}}}
	for _, tc := range []struct {
		name      string
		method    string
		overrides map[string]any
		message   string
	}{
		{"method", "password", nil, "Invalid discriminator value. Expected 'simple-bind'"},
		{"provider missing", "simple-bind", map[string]any{"provider": nil}, "Required"},
		{"provider unknown", "simple-bind", map[string]any{"provider": "openldap"}, "Invalid enum value. Expected 'active-directory', received 'openldap'"},
		{"url scheme", "simple-bind", map[string]any{"url": "https://dc1.example.org"}, "Invalid LDAP URL"},
		{"url blank", "simple-bind", map[string]any{"url": "  "}, "URL required"},
		{"dn format", "simple-bind", map[string]any{"dn": "not a dn"}, "Invalid DN/UPN format"},
		{"password blank", "simple-bind", map[string]any{"password": " "}, "Password required"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := lookups.ValidateCredentials(t.Context(), models.AppLDAP, tc.method, ldapFields(t, tc.overrides))
			var validation *errutil.ValidationError
			require.ErrorAs(t, err, &validation)
			require.ErrorContains(t, err, tc.message)
		})
	}
}

func TestValidateLDAPCredentials_RespectsEgressPolicy(t *testing.T) {
	lookups := &Lookups{deps: &LookupsDeps{Dial: blockedDialer(t, "dc1.example.org:636")}}
	_, err := lookups.ValidateCredentials(t.Context(), models.AppLDAP, "simple-bind", ldapFields(t, nil))
	requireBadRequest(t, err, "Unable to validate connection: Local IPs not allowed as URL")

	lookups = &Lookups{deps: &LookupsDeps{Dial: blockedDialer(t, "dc1.example.org:389")}}
	_, err = lookups.ValidateCredentials(t.Context(), models.AppLDAP, "simple-bind", ldapFields(t, map[string]any{"url": "ldap://dc1.example.org"}))
	requireBadRequest(t, err, "Unable to validate connection: Local IPs not allowed as URL")
}

func TestValidateMongoCredentials(t *testing.T) {
	fields := func(overrides map[string]any) map[string]json.RawMessage {
		values := map[string]any{"host": "Mongo.Example.org", "port": 27017, "username": "admin", "password": "pw", "database": " app ", "tlsEnabled": false, "tlsRejectUnauthorized": true}
		for key, value := range overrides {
			if value == nil {
				delete(values, key)
				continue
			}
			values[key] = value
		}
		return rawCredentials(t, values)
	}
	refuse := &Lookups{deps: &LookupsDeps{Dial: func(context.Context, string, string) (net.Conn, error) {
		t.Fatal("invalid credentials must not dial")
		return nil, nil
	}}}
	for name, overrides := range map[string]map[string]any{
		"port":     {"port": nil},
		"database": {"database": " "},
		"tls":      {"tlsEnabled": nil},
		"username": {"username": ""},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := refuse.ValidateCredentials(t.Context(), models.AppMongoDB, "username-and-password", fields(overrides))
			var validation *errutil.ValidationError
			require.ErrorAs(t, err, &validation)
		})
	}
	lookups := &Lookups{deps: &LookupsDeps{Dial: blockedDialer(t, "mongo.example.org:27017")}}
	_, err := lookups.ValidateCredentials(t.Context(), models.AppMongoDB, "username-and-password", fields(nil))
	var refusal *errutil.Error
	require.ErrorAs(t, err, &refusal)
	require.Equal(t, http.StatusBadRequest, refusal.Status)
	require.Contains(t, refusal.Message, "Unable to validate connection: ")
}

func TestBindDomain(t *testing.T) {
	domain, err := bindDomain("svc@Corp.Example.com")
	require.NoError(t, err)
	require.Equal(t, "corp.example.com", domain)
	domain, err = bindDomain("CN=svc,OU=Users,DC=us,DC=Test,DC=com")
	require.NoError(t, err)
	require.Equal(t, "us.test.com", domain)
	require.Equal(t, "DC=us,DC=test,DC=com", domainBaseDN(domain))
	_, err = bindDomain("CN=svc,OU=Users")
	requireBadRequest(t, err, "Unable to determine the domain from the LDAP connection's DN. Use a distinguished name containing DC components, or a user principal name like user@domain.com")
}

func TestSIDString(t *testing.T) {
	raw := []byte{1, 5, 0, 0, 0, 0, 0, 5, 21, 0, 0, 0, 0xa1, 0x86, 0x01, 0x00, 0x02, 0, 0, 0, 0x03, 0, 0, 0, 0x01, 0x02, 0, 0}
	sid, ok := sidString(raw)
	require.True(t, ok)
	require.Equal(t, "S-1-5-21-100001-2-3-513", sid)
	_, ok = sidString(raw[:10])
	require.False(t, ok)
}

func TestListLDAPLookups_RefuseGatewayConnections(t *testing.T) {
	gateway := uuid.New()
	raw, err := json.Marshal(map[string]any{"provider": "active-directory", "url": "ldap://dc1.example.org", "dn": "svc@example.org", "password": "pw"})
	require.NoError(t, err)
	lookups := &Lookups{deps: &LookupsDeps{Connector: &fakeConnector{connection: &models.Revealed{ID: uuid.New(), App: models.AppLDAP, GatewayID: &gateway, Credentials: raw}}}}
	_, err = lookups.ListLDAPMachines(t.Context(), nil, uuid.New(), "", 50)
	var refusal *errutil.Error
	require.ErrorAs(t, err, &refusal)
	require.Equal(t, http.StatusNotImplemented, refusal.Status)
	_, _, err = lookups.ListLDAPGroups(t.Context(), nil, uuid.New(), "")
	require.ErrorAs(t, err, &refusal)
	require.Equal(t, http.StatusNotImplemented, refusal.Status)
}

func TestListLDAPMachines_ServesCachedResult(t *testing.T) {
	raw, err := json.Marshal(map[string]any{"provider": "active-directory", "url": "ldap://dc1.example.org", "dn": "svc@example.org", "password": "pw"})
	require.NoError(t, err)
	id := uuid.New()
	cache := &mapCache{items: map[string]string{"ldap-directory-machines-" + id.String() + "-50-web": `[{"hostname":"web1.example.org"}]`}}
	lookups := &Lookups{deps: &LookupsDeps{Cache: cache, Connector: &fakeConnector{connection: &models.Revealed{ID: id, App: models.AppLDAP, Credentials: raw}},
		Dial: func(context.Context, string, string) (net.Conn, error) {
			t.Fatal("a cached read must not dial")
			return nil, nil
		}}}
	machines, err := lookups.ListLDAPMachines(t.Context(), nil, id, "WEB", 50)
	require.NoError(t, err)
	require.Equal(t, []DirectoryMachine{{Hostname: "web1.example.org"}}, machines)
}

type mapCache struct{ items map[string]string }

func (c *mapCache) GetItem(_ context.Context, key string) (string, error) { return c.items[key], nil }

func (c *mapCache) SetItemWithExpiry(_ context.Context, key string, _ time.Duration, value string) error {
	c.items[key] = value
	return nil
}

func TestTransitionToPlatform_RefusesUnsupportedProvider(t *testing.T) {
	lookups := &Lookups{deps: &LookupsDeps{}}
	saved := false
	err := lookups.TransitionToPlatform(t.Context(), models.AppRedis, []byte(`{}`), func(context.Context, []byte) error {
		saved = true
		return nil
	})
	requireBadRequest(t, err, "Redis Connections do not support platform managed credentials.")
	require.False(t, saved)
}

func TestAlterLoginStatement(t *testing.T) {
	require.Equal(t, "ALTER USER `app`@'%' IDENTIFIED BY 'pw';", alterLoginStatement(models.AppMySql, "app", "pw"))
	require.Equal(t, "ALTER LOGIN [a]]b] WITH PASSWORD = 'pw';", alterLoginStatement(models.AppMsSql, "a]b", "pw"))
	require.Equal(t, `ALTER USER "APP" IDENTIFIED BY "pw"`, alterLoginStatement(models.AppOracleDB, "APP", "pw"))
	require.Equal(t, `ALTER USER "a""b" WITH PASSWORD 'pw';`, alterLoginStatement(models.AppPostgres, `a"b`, "pw"))
	require.Equal(t, "user", roleUsername("user.main", "aws.connect.psdb.cloud"))
	require.Equal(t, "user.main", roleUsername("user.main", "db.example.org"))
}
