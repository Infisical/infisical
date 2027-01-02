//go:build integration

package providers

import (
	"context"
	"net"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/platform/pg/pgtest"
)

func TestSQLDatabaseLeaseLifecycleOnPostgres(t *testing.T) {
	ctx := context.Background()
	conn := pgtest.New(t).Primary().Config().ConnConfig
	var dialer net.Dialer
	provider := SQLDatabase{Dial: dialer.DialContext}
	inputs := Inputs{
		"client": "postgres", "host": conn.Host, "port": float64(conn.Port), "database": conn.Database,
		"username": conn.User, "password": conn.Password,
		"creationStatement":   `CREATE USER "{{username}}" WITH PASSWORD '{{password}}' VALID UNTIL '{{expiration}}'; GRANT CONNECT ON DATABASE "{{database}}" TO "{{username}}";`,
		"renewStatement":      `ALTER USER "{{username}}" VALID UNTIL '{{expiration}}';`,
		"revocationStatement": `REVOKE ALL ON DATABASE "{{database}}" FROM "{{username}}"; DROP USER "{{username}}";`,
	}
	if err := provider.ValidateConnection(ctx, inputs, ""); err != nil {
		t.Fatal(err)
	}

	issued, err := provider.Create(ctx, CreateRequest{Inputs: inputs, ExpireAt: time.Now().Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	login := conn.Copy()
	login.User, login.Password = issued.Data["DB_USERNAME"].(string), issued.Data["DB_PASSWORD"].(string)
	leased, err := pgx.ConnectConfig(ctx, login)
	if err != nil {
		t.Fatalf("leased credentials should log in: %v", err)
	}
	leased.Close(ctx) //nolint:errcheck // probe

	if _, err := provider.Renew(ctx, inputs, issued.EntityID, time.Now().Add(2*time.Hour), ""); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.Revoke(ctx, RevokeRequest{Inputs: inputs, EntityID: issued.EntityID}); err != nil {
		t.Fatal(err)
	}
	if c, err := pgx.ConnectConfig(ctx, login); err == nil {
		c.Close(ctx) //nolint:errcheck // probe
		t.Fatal("revoked credentials should no longer log in")
	}

	if _, err := provider.Revoke(ctx, RevokeRequest{Inputs: inputs, EntityID: issued.EntityID}); err == nil ||
		errText(err)[:len("Failed to revoke lease from provider: ")] != "Failed to revoke lease from provider: " {
		t.Fatalf("revoking a missing user should fail with the provider message, got %v", err)
	}
}
