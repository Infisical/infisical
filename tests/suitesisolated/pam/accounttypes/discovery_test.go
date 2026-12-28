package accounttypes_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/ldap"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// sourceRoutes are a discovery source type's own operations.
type sourceRoutes struct {
	create func(context.Context, *api.ClientWithResponses, io.Reader) (api.Responder, error)
	get    func(context.Context, *api.ClientWithResponses, uuid.UUID) (api.Responder, error)
	update func(context.Context, *api.ClientWithResponses, uuid.UUID, io.Reader) (api.Responder, error)
	del    func(context.Context, *api.ClientWithResponses, uuid.UUID) (api.Responder, error)
	scan   func(context.Context, *api.ClientWithResponses, uuid.UUID) (api.Responder, error)
}

var unixSource = sourceRoutes{
	create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
		return c.CreateUnixPamDiscoverySourceWithBodyWithResponse(ctx, jsonType, b)
	},
	get: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
		return c.GetUnixPamDiscoverySourceWithResponse(ctx, id)
	},
	update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
		return c.UpdateUnixPamDiscoverySourceWithBodyWithResponse(ctx, id, jsonType, b)
	},
	del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
		return c.DeleteUnixPamDiscoverySourceWithResponse(ctx, id)
	},
	scan: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
		return c.ScanUnixPamDiscoverySourceWithResponse(ctx, id)
	},
}

var mssqlSource = sourceRoutes{
	create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
		return c.CreateMssqlPamDiscoverySourceWithBodyWithResponse(ctx, jsonType, b)
	},
	get: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
		return c.GetMssqlPamDiscoverySourceWithResponse(ctx, id)
	},
	update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
		return c.UpdateMssqlPamDiscoverySourceWithBodyWithResponse(ctx, id, jsonType, b)
	},
	del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
		return c.DeleteMssqlPamDiscoverySourceWithResponse(ctx, id)
	},
	scan: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
		return c.ScanMssqlPamDiscoverySourceWithResponse(ctx, id)
	},
}

var activeDirectorySource = sourceRoutes{
	create: func(ctx context.Context, c *api.ClientWithResponses, b io.Reader) (api.Responder, error) {
		return c.CreateActiveDirectoryPamDiscoverySourceWithBodyWithResponse(ctx, jsonType, b)
	},
	get: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
		return c.GetActiveDirectoryPamDiscoverySourceWithResponse(ctx, id)
	},
	update: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID, b io.Reader) (api.Responder, error) {
		return c.UpdateActiveDirectoryPamDiscoverySourceWithBodyWithResponse(ctx, id, jsonType, b)
	},
	del: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
		return c.DeleteActiveDirectoryPamDiscoverySourceWithResponse(ctx, id)
	},
	scan: func(ctx context.Context, c *api.ClientWithResponses, id uuid.UUID) (api.Responder, error) {
		return c.ScanActiveDirectoryPamDiscoverySourceWithResponse(ctx, id)
	},
}

type discoveryEnv struct {
	tn     *harness.Tenant
	gw     pam.Gateway
	routes sourceRoutes
}

func (d discoveryEnv) create(t *testing.T, credentialAccountID uuid.UUID, configuration map[string]any) uuid.UUID {
	t.Helper()
	res, err := d.routes.create(t.Context(), d.tn.Admin.API, pam.JSONBody(t, map[string]any{
		"name": "src-" + id.Short(), "credentialAccountId": credentialAccountID, "gatewayId": d.gw.ID, "configuration": configuration,
	}))
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
	var body struct {
		Source struct {
			ID uuid.UUID `json:"id"`
		} `json:"source"`
	}
	require.NoError(t, json.Unmarshal(res.Base().Body, &body))
	return body.Source.ID
}

type discoveryRun struct {
	Status        string          `json:"status"`
	ErrorMessage  *string         `json:"errorMessage"`
	MachineErrors json.RawMessage `json:"machineErrors"`
}

func (d discoveryEnv) runs(t *testing.T, sourceID uuid.UUID) []discoveryRun {
	t.Helper()
	res, err := d.tn.Admin.API.ListPamDiscoveryRunsWithResponse(t.Context(), sourceID, nil)
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
	var body struct {
		Runs []discoveryRun `json:"runs"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &body))
	return body.Runs
}

// scan starts a scan and returns its run once the product records it finished.
func (d discoveryEnv) scan(t *testing.T, sourceID uuid.UUID) discoveryRun {
	t.Helper()
	before := len(d.runs(t, sourceID))
	res, err := d.routes.scan(t.Context(), d.tn.Admin.API, sourceID)
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
	var last discoveryRun
	wait.Until(t, "the scan run to finish", func() bool {
		runs := d.runs(t, sourceID)
		if len(runs) <= before {
			return false
		}
		last = runs[0]
		return last.Status != "running"
	})
	return last
}

// staged maps each discovered account's fingerprint to its account type.
func (d discoveryEnv) staged(t *testing.T, sourceID uuid.UUID) map[string]string {
	t.Helper()
	res, err := d.tn.Admin.API.ListPamDiscoveredAccountsWithResponse(t.Context(), sourceID,
		&api.ListPamDiscoveredAccountsParams{Limit: new(float32(100))})
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
	var body struct {
		DiscoveredAccounts []struct {
			Fingerprint string `json:"fingerprint"`
			AccountType string `json:"accountType"`
		} `json:"discoveredAccounts"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &body))
	out := map[string]string{}
	for _, a := range body.DiscoveredAccounts {
		out[a.Fingerprint] = a.AccountType
	}
	return out
}

func requireCompleted(t *testing.T, r discoveryRun) {
	t.Helper()
	reason := ""
	if r.ErrorMessage != nil {
		reason = *r.ErrorMessage
	}
	require.Equalf(t, "completed", r.Status, "run error: %s, machine errors: %s", reason, r.MachineErrors)
}

// requireSourceLifecycle renames a source, reads it back and deletes it through its type's routes.
func requireSourceLifecycle(t *testing.T, d discoveryEnv, sourceID uuid.UUID) {
	t.Helper()
	renamed := "renamed-" + id.Short()
	updated, err := d.routes.update(t.Context(), d.tn.Admin.API, sourceID, pam.JSONBody(t, map[string]any{"name": renamed}))
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, updated)
	got, err := d.routes.get(t.Context(), d.tn.Admin.API, sourceID)
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, got)
	require.Contains(t, string(got.Base().Body), renamed)
	deleted, err := d.routes.del(t.Context(), d.tn.Admin.API, sourceID)
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, deleted)
	gone, err := d.routes.get(t.Context(), d.tn.Admin.API, sourceID)
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusNotFound, gone)
}

func TestPamDiscovery_Unix(t *testing.T) {
	h := harness.From(t)

	setup := func(t *testing.T) (discoveryEnv, *env, uuid.UUID) {
		e := newEnv(t, h, pam.SSH)
		user, password := e.target.NewUser(t)
		cred := e.mustCreate(t, user, password)
		d := discoveryEnv{tn: e.tn, gw: e.gateway, routes: unixSource}
		return d, e, d.create(t, cred, map[string]any{"cidrRanges": []string{e.target.Host}, "credentialAccountIds": []uuid.UUID{cred}})
	}

	t.Run("should stage a user created on the host as a discovered SSH account", func(t *testing.T) {
		// Setup
		d, e, source := setup(t)
		found, _ := e.target.NewUser(t)

		// Action
		run := d.scan(t, source)

		// Assert
		requireCompleted(t, run)
		require.Equal(t, "ssh", d.staged(t, source)[e.target.Host+":"+found])
	})

	t.Run("should rename, read and delete the source through its type's routes", func(t *testing.T) {
		d, _, source := setup(t)
		requireSourceLifecycle(t, d, source)
	})
}

func TestPamDiscovery_Mssql(t *testing.T) {
	h := harness.From(t)

	setup := func(t *testing.T) (discoveryEnv, *env, uuid.UUID) {
		e := newEnv(t, h, pam.MSSQL)
		cred := e.mustCreate(t, pam.MSSQL.AdminUser, pam.MSSQL.AdminPassword)
		d := discoveryEnv{tn: e.tn, gw: e.gateway, routes: mssqlSource}
		return d, e, d.create(t, cred, map[string]any{"hosts": []string{e.target.Host}, "credentialAccountIds": []uuid.UUID{cred}})
	}

	t.Run("should stage a login created on the server as a discovered MSSQL account", func(t *testing.T) {
		// Setup
		d, e, source := setup(t)
		login, _ := e.target.NewUser(t)

		// Action
		run := d.scan(t, source)

		// Assert
		requireCompleted(t, run)
		require.Equal(t, "mssql", d.staged(t, source)[fmt.Sprintf("%s:%d:%s", e.target.Host, e.target.Port, login)])
	})

	t.Run("should rename, read and delete the source through its type's routes", func(t *testing.T) {
		d, _, source := setup(t)
		requireSourceLifecycle(t, d, source)
	})
}

// adObjectGUID is how Active Directory stores a GUID: its first three fields little endian.
func adObjectGUID(g uuid.UUID) string {
	b := g[:]
	raw := []byte{b[3], b[2], b[1], b[0], b[5], b[4], b[7], b[6]}
	raw = append(raw, b[8:]...)
	return base64.StdEncoding.EncodeToString(raw)
}

func TestPamDiscovery_ActiveDirectory(t *testing.T) {
	h := harness.From(t)

	setup := func(t *testing.T) (discoveryEnv, *ldap.ControlPlane, uuid.UUID) {
		tn := h.NewTenant(t)
		e := newServiceEnv(t, tn, pam.NewDirectGateway(t, tn).Gateway, "windows-ad")
		dc := ldap.Open(t, fixture.FakenetAdmin(t, tn))
		upn := "svc" + id.Short() + "@" + dc.Domain()
		bindPassword := newPassword()
		dc.AddUser(t, "svc"+id.Short(), bindPassword, map[string][]string{"userPrincipalName": {upn}})
		cred, status, body := e.create(t, map[string]any{
			"domain": dc.Domain(), "dcAddress": fakenet.IP, "hosts": "srv01." + dc.Domain(), "port": ldap.Port,
			"rdpPort": 3389, "useLdaps": false, "ldapRejectUnauthorized": false,
		}, map[string]any{"username": upn, "password": bindPassword})
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		d := discoveryEnv{tn: tn, gw: e.gw, routes: activeDirectorySource}
		return d, dc, d.create(t, cred, map[string]any{"scanLocalAccounts": false, "discoverDependencies": false})
	}

	t.Run("should stage a domain user as a discovered Windows AD account keyed by its objectGUID", func(t *testing.T) {
		// Setup
		d, dc, source := setup(t)
		guid := uuid.New()
		sam := "jdoe" + id.Short()
		dc.Add(t, ldap.Entry{
			DN:         "cn=" + sam + ",ou=people," + dc.BaseDN,
			Attributes: map[string][]string{"objectClass": {"user"}, "objectCategory": {"person"}, "sAMAccountName": {sam}},
			Binary:     map[string][]string{"objectGUID": {adObjectGUID(guid)}},
		})

		// Action
		run := d.scan(t, source)

		// Assert
		requireCompleted(t, run)
		require.Equal(t, "windows-ad", d.staged(t, source)[dc.Domain()+":"+guid.String()])
	})

	t.Run("should rename, read and delete the source through its type's routes", func(t *testing.T) {
		d, _, source := setup(t)
		requireSourceLifecycle(t, d, source)
	})
}
