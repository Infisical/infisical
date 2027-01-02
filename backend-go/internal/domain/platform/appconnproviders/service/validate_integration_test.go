//go:build integration

package service

import (
	"context"
	"net"
	"strconv"
	"testing"

	"github.com/docker/go-connections/nat"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/wait"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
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
