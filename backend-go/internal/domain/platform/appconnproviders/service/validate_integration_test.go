//go:build integration

package service

import (
	"context"
	"encoding/json"
	"net"
	"strconv"
	"testing"

	"github.com/docker/go-connections/nat"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/wait"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func startContainer(t *testing.T, request *testcontainers.ContainerRequest, port string) (host string, mappedPort int) {
	t.Helper()
	ctx := context.Background()
	container, err := testcontainers.GenericContainer(ctx, testcontainers.GenericContainerRequest{ContainerRequest: *request, Started: true})
	require.NoError(t, err)
	t.Cleanup(func() { _ = container.Terminate(context.Background()) })
	host, err = container.Host(ctx)
	require.NoError(t, err)
	mapped, err := container.MappedPort(ctx, nat.Port(port))
	require.NoError(t, err)
	mappedPort, err = strconv.Atoi(mapped.Port())
	require.NoError(t, err)
	return host, mappedPort
}

func directLookups() *Lookups {
	return &Lookups{deps: &LookupsDeps{Dial: (&net.Dialer{}).DialContext}}
}

func TestValidateCredentials_MySQL(t *testing.T) {
	password := uuid.NewString()
	host, port := startContainer(t, &testcontainers.ContainerRequest{
		Image:        "mysql:8.0",
		ExposedPorts: []string{"3306/tcp"},
		Env:          map[string]string{"MYSQL_ROOT_PASSWORD": password, "MYSQL_DATABASE": "app"},
		WaitingFor:   wait.ForLog("port: 3306  MySQL Community Server"),
	}, "3306/tcp")
	fields := rawCredentials(t, map[string]any{"host": host, "port": port, "database": "app", "username": "root", "password": password, "sslEnabled": false, "sslRejectUnauthorized": true})
	out, err := directLookups().ValidateCredentials(t.Context(), models.AppMySql, "username-and-password", fields)
	require.NoError(t, err)
	require.Contains(t, string(out), `"database":"app"`)

	fields["password"] = rawCredentials(t, map[string]any{"p": uuid.NewString()})["p"]
	_, err = directLookups().ValidateCredentials(t.Context(), models.AppMySql, "username-and-password", fields)
	require.ErrorContains(t, err, "Unable to validate connection")
}

func TestValidateCredentials_MongoDB(t *testing.T) {
	password := uuid.NewString()
	host, port := startContainer(t, &testcontainers.ContainerRequest{
		Image:        "mongo:7",
		ExposedPorts: []string{"27017/tcp"},
		Env:          map[string]string{"MONGO_INITDB_ROOT_USERNAME": "root", "MONGO_INITDB_ROOT_PASSWORD": password},
		WaitingFor:   wait.ForLog("Waiting for connections").WithOccurrence(2),
	}, "27017/tcp")
	fields := rawCredentials(t, map[string]any{"host": host, "port": port, "database": "admin", "username": "root", "password": password, "tlsEnabled": false, "tlsRejectUnauthorized": true})
	_, err := directLookups().ValidateCredentials(t.Context(), models.AppMongoDB, "username-and-password", fields)
	require.NoError(t, err)

	fields["password"] = rawCredentials(t, map[string]any{"p": uuid.NewString()})["p"]
	_, err = directLookups().ValidateCredentials(t.Context(), models.AppMongoDB, "username-and-password", fields)
	require.ErrorContains(t, err, "Unable to validate connection")
}

func TestValidateCredentials_MSSQL(t *testing.T) {
	password := "Aa1!" + uuid.NewString()
	host, port := startContainer(t, &testcontainers.ContainerRequest{
		Image:        "mcr.microsoft.com/mssql/server:2022-latest",
		ExposedPorts: []string{"1433/tcp"},
		Env:          map[string]string{"ACCEPT_EULA": "Y", "MSSQL_SA_PASSWORD": password},
		WaitingFor:   wait.ForLog("Recovery is complete"),
	}, "1433/tcp")
	fields := rawCredentials(t, map[string]any{"host": host, "port": port, "database": "master", "username": "sa", "password": password, "sslEnabled": false, "sslRejectUnauthorized": true})
	_, err := directLookups().ValidateCredentials(t.Context(), models.AppMsSql, "username-and-password", fields)
	require.NoError(t, err)

	fields["password"] = rawCredentials(t, map[string]any{"p": uuid.NewString()})["p"]
	_, err = directLookups().ValidateCredentials(t.Context(), models.AppMsSql, "username-and-password", fields)
	require.ErrorContains(t, err, "Unable to validate connection")
}

func TestValidateCredentials_LDAP(t *testing.T) {
	password := uuid.NewString()
	host, port := startContainer(t, &testcontainers.ContainerRequest{
		Image:        "osixia/openldap:1.5.0",
		ExposedPorts: []string{"389/tcp"},
		Env:          map[string]string{"LDAP_DOMAIN": "example.org", "LDAP_ADMIN_PASSWORD": password},
		WaitingFor:   wait.ForLog("slapd starting"),
	}, "389/tcp")
	fields := ldapFields(t, map[string]any{"url": "ldap://" + net.JoinHostPort(host, strconv.Itoa(port)), "dn": "cn=admin,dc=example,dc=org", "password": password})
	_, err := directLookups().ValidateCredentials(t.Context(), models.AppLDAP, "simple-bind", fields)
	require.NoError(t, err)

	fields["password"] = rawCredentials(t, map[string]any{"p": uuid.NewString()})["p"]
	_, err = directLookups().ValidateCredentials(t.Context(), models.AppLDAP, "simple-bind", fields)
	require.ErrorContains(t, err, "Unable to validate connection: Bind Error")
}

// MySQL commits ALTER USER implicitly, so only Postgres can show a failed save rolling back.
func TestTransitionToPlatform(t *testing.T) {
	for _, tc := range []struct {
		app                 models.App
		request             testcontainers.ContainerRequest
		port, user, db      string
		rollsBackFailedSave bool
	}{
		{models.AppMySql, testcontainers.ContainerRequest{Image: "mysql:8.0", ExposedPorts: []string{"3306/tcp"},
			Env: map[string]string{"MYSQL_DATABASE": "app"}, WaitingFor: wait.ForLog("port: 3306  MySQL Community Server")},
			"3306/tcp", "root", "app", false},
		{models.AppPostgres, testcontainers.ContainerRequest{Image: "postgres:14-alpine", ExposedPorts: []string{"5432/tcp"},
			Env: map[string]string{"POSTGRES_DB": "app"}, WaitingFor: wait.ForLog("database system is ready to accept connections").WithOccurrence(2)},
			"5432/tcp", "postgres", "app", true},
	} {
		t.Run(string(tc.app), func(t *testing.T) {
			password := uuid.NewString()
			tc.request.Env["MYSQL_ROOT_PASSWORD"], tc.request.Env["POSTGRES_PASSWORD"] = password, password
			host, port := startContainer(t, &tc.request, tc.port)
			fields := rawCredentials(t, map[string]any{"host": host, "port": port, "database": tc.db, "username": tc.user, "password": password, "sslEnabled": false, "sslRejectUnauthorized": true})
			validated, err := directLookups().ValidateCredentials(t.Context(), tc.app, "username-and-password", fields)
			require.NoError(t, err)

			if tc.rollsBackFailedSave {
				err = directLookups().TransitionToPlatform(t.Context(), tc.app, validated, func(context.Context, []byte) error {
					return errutil.BadRequest("An App Connection with the name %q already exists", "taken")
				})
				require.ErrorContains(t, err, "already exists")
				_, err = directLookups().ValidateCredentials(t.Context(), tc.app, "username-and-password", fields)
				require.NoError(t, err, "a failed save keeps the old password")
			}

			var saved []byte
			err = directLookups().TransitionToPlatform(t.Context(), tc.app, validated, func(_ context.Context, credentials []byte) error {
				saved = credentials
				return nil
			})
			require.NoError(t, err)
			_, err = directLookups().ValidateCredentials(t.Context(), tc.app, "username-and-password", fields)
			require.ErrorContains(t, err, "Unable to validate connection")
			var stored map[string]json.RawMessage
			require.NoError(t, json.Unmarshal(saved, &stored))
			_, err = directLookups().ValidateCredentials(t.Context(), tc.app, "username-and-password", stored)
			require.NoError(t, err)
		})
	}
}
