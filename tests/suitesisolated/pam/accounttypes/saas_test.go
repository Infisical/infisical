package accounttypes_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/kubernetes"
	"github.com/Infisical/infisical/tests/fakes/ldap"
	"github.com/Infisical/infisical/tests/fakes/snowflake"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

// newGatewayEnv puts the account type behind a real gateway, which dials the type's fake itself.
func newGatewayEnv(t *testing.T, h *harness.Stack, accountType string) *cloudEnv {
	t.Helper()
	tn := h.NewTenant(t)
	return newServiceEnv(t, tn, pam.NewDirectGateway(t, tn).Gateway, accountType)
}

// requireUpdatedAndDeleted updates, health-checks and deletes the folder's account through its type's routes.
func requireUpdatedAndDeleted(t *testing.T, e *cloudEnv, update map[string]any) {
	t.Helper()
	accountID := e.accountIDs(t)[0]
	updated, err := e.routes.update(t.Context(), e.tn.Admin.API, accountID, pam.JSONBody(t, update))
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, updated)
	require.Equal(t, "healthy", e.healthStatus(t, accountID))
	deleted, err := e.routes.del(t.Context(), e.tn.Admin.API, accountID)
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, deleted)
	require.Empty(t, e.accountIDs(t))
}

func TestPamAccountTypes_Snowflake(t *testing.T) {
	h := harness.From(t)

	setup := func(t *testing.T) (*cloudEnv, *snowflake.ControlPlane, map[string]any) {
		e := newGatewayEnv(t, h, "snowflake")
		account := snowflake.Open(t, fixture.FakenetAdmin(t, e.tn))
		return e, account, map[string]any{"account": account.Name, "database": "ANALYTICS"}
	}

	t.Run("should save an account whose password logs in to Snowflake and runs a statement", func(t *testing.T) {
		// Setup
		e, account, connection := setup(t)
		password := newPassword()
		account.AddUser(t, "PAM_USER", snowflake.User{Password: password})

		// Action
		accountID, status, body := e.create(t, connection, map[string]any{"authMethod": "password", "username": "pam_user", "password": password})

		// Assert
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		require.Equal(t, "healthy", e.healthStatus(t, accountID))
		require.Contains(t, account.State(t).Statements, "SELECT 1")
	})

	t.Run("should save an account that logs in with a programmatic access token", func(t *testing.T) {
		// Setup
		e, account, connection := setup(t)
		token := "pat-" + id.Nonce()
		account.AddUser(t, "PAM_USER", snowflake.User{Token: token})

		// Action
		accountID, status, body := e.create(t, connection, map[string]any{"authMethod": "programmatic-access-token", "username": "pam_user", "token": token})

		// Assert
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		require.Equal(t, "healthy", e.healthStatus(t, accountID))
	})

	t.Run("should give Snowflake's refusal when the password is wrong", func(t *testing.T) {
		// Setup
		e, account, connection := setup(t)
		account.AddUser(t, "PAM_USER", snowflake.User{Password: newPassword()})

		// Action
		_, status, body := e.create(t, connection, map[string]any{"authMethod": "password", "username": "pam_user", "password": newPassword()})

		// Assert
		requireRefusedConnectionTest(t, e, status, body, "Incorrect username or password was specified.")
	})

	t.Run("should update the password and delete the account through its type's routes", func(t *testing.T) {
		// Setup
		e, account, connection := setup(t)
		first, second := newPassword(), newPassword()
		account.AddUser(t, "PAM_USER", snowflake.User{Password: first})
		_, status, body := e.create(t, connection, map[string]any{"authMethod": "password", "username": "pam_user", "password": first})
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		account.AddUser(t, "PAM_USER", snowflake.User{Password: second})

		// Action and Assert
		requireUpdatedAndDeleted(t, e, map[string]any{"credentials": map[string]any{"authMethod": "password", "username": "pam_user", "password": second}})
	})
}

func TestPamAccountTypes_Kubernetes(t *testing.T) {
	h := harness.From(t)
	connection := map[string]any{"url": kubernetes.Service.URL(), "sslRejectUnauthorized": true}
	tokenAuth := func(token string) map[string]any {
		return map[string]any{"authMethod": "service-account-token", "serviceAccountToken": token}
	}

	t.Run("should save an account whose service account token reads the API server", func(t *testing.T) {
		// Setup
		e := newGatewayEnv(t, h, "kubernetes")
		token := kubernetes.APIToken(t, fixture.FakenetAdmin(t, e.tn))

		// Action
		accountID, status, body := e.create(t, connection, tokenAuth(token))

		// Assert
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		require.Equal(t, "healthy", e.healthStatus(t, accountID))
	})

	t.Run("should give the API server's refusal when the token is not accepted", func(t *testing.T) {
		// Setup
		e := newGatewayEnv(t, h, "kubernetes")
		unknown := "sa-" + id.Nonce()
		fakenet.Track(t, fixture.FakenetAdmin(t, e.tn), kubernetes.Service.Host(), unknown)

		// Action
		_, status, body := e.create(t, connection, tokenAuth(unknown))

		// Assert
		requireRefusedConnectionTest(t, e, status, body, "kubernetes API rejected the credentials (HTTP 401)")
	})

	t.Run("should update the token and delete the account through its type's routes", func(t *testing.T) {
		// Setup
		e := newGatewayEnv(t, h, "kubernetes")
		admin := fixture.FakenetAdmin(t, e.tn)
		_, status, body := e.create(t, connection, tokenAuth(kubernetes.APIToken(t, admin)))
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))

		// Action and Assert
		requireUpdatedAndDeleted(t, e, map[string]any{"credentials": tokenAuth(kubernetes.APIToken(t, admin))})
	})
}

func TestPamAccountTypes_WindowsAd(t *testing.T) {
	h := harness.From(t)

	setup := func(t *testing.T) (*cloudEnv, *ldap.ControlPlane, map[string]any) {
		e := newGatewayEnv(t, h, "windows-ad")
		dc := ldap.Open(t, fixture.FakenetAdmin(t, e.tn))
		return e, dc, map[string]any{
			"domain": dc.Domain(), "dcAddress": fakenet.IP, "hosts": "srv01." + dc.Domain(), "port": ldap.Port,
			"rdpPort": 3389, "useLdaps": false, "ldapRejectUnauthorized": false,
		}
	}
	addUser := func(t *testing.T, dc *ldap.ControlPlane, password string) string {
		upn := "svc" + id.Short() + "@" + dc.Domain()
		dc.AddUser(t, "svc"+id.Short(), password, map[string][]string{"userPrincipalName": {upn}})
		return upn
	}

	t.Run("should save an account whose password binds to the domain controller", func(t *testing.T) {
		// Setup
		e, dc, connection := setup(t)
		password := newPassword()
		upn := addUser(t, dc, password)

		// Action
		accountID, status, body := e.create(t, connection, map[string]any{"username": upn, "password": password})

		// Assert
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		require.Equal(t, "healthy", e.healthStatus(t, accountID))
	})

	t.Run("should give the directory's refusal when the password is wrong", func(t *testing.T) {
		// Setup
		e, dc, connection := setup(t)
		upn := addUser(t, dc, newPassword())

		// Action
		_, status, body := e.create(t, connection, map[string]any{"username": upn, "password": newPassword()})

		// Assert
		requireRefusedConnectionTest(t, e, status, body, "Invalid Credentials")
	})

	t.Run("should update the password and delete the account through its type's routes", func(t *testing.T) {
		// Setup
		e, dc, connection := setup(t)
		first, second := newPassword(), newPassword()
		upn := addUser(t, dc, first)
		secondUPN := addUser(t, dc, second)
		_, status, body := e.create(t, connection, map[string]any{"username": upn, "password": first})
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))

		// Action and Assert
		requireUpdatedAndDeleted(t, e, map[string]any{"credentials": map[string]any{"username": secondUPN, "password": second}})
	})
}

// A Windows account's create check only opens the RDP port; WinRM rotation is out of scope here.
func TestPamAccountTypes_Windows(t *testing.T) {
	h := harness.From(t)
	credentials := map[string]any{"username": "Administrator", "password": newPassword()}

	t.Run("should save an account whose RDP port accepts connections", func(t *testing.T) {
		// Setup
		e := newGatewayEnv(t, h, "windows")

		// Action
		_, status, body := e.create(t, map[string]any{"host": fakenet.IP, "port": ldap.Port}, credentials)

		// Assert
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))
		require.Len(t, e.accountIDs(t), 1)
	})

	t.Run("should refuse and create nothing when nothing listens on the RDP port", func(t *testing.T) {
		// Setup
		e := newGatewayEnv(t, h, "windows")

		// Action
		_, status, body := e.create(t, map[string]any{"host": fakenet.IP, "port": 3389}, credentials)

		// Assert
		requireRefusedConnectionTest(t, e, status, body, "Connection test failed")
	})

	t.Run("should update and delete the account through its type's routes", func(t *testing.T) {
		// Setup
		e := newGatewayEnv(t, h, "windows")
		accountID, status, body := e.create(t, map[string]any{"host": fakenet.IP, "port": ldap.Port}, credentials)
		require.Equalf(t, http.StatusOK, status, "body: %s", apierr.Body(body))

		// Action
		updated, err := e.routes.update(t.Context(), e.tn.Admin.API, accountID,
			pam.JSONBody(t, map[string]any{"credentials": map[string]any{"username": "Administrator", "password": newPassword()}}))
		require.NoError(t, err)
		deleted, err := e.routes.del(t.Context(), e.tn.Admin.API, accountID)
		require.NoError(t, err)

		// Assert
		pam.RequireStatus(t, http.StatusOK, updated)
		pam.RequireStatus(t, http.StatusOK, deleted)
		require.Empty(t, e.accountIDs(t))
	})
}
