package providers

import (
	"context"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
)

func redisTestSetup(t *testing.T) (*miniredis.Miniredis, Redis, Inputs) {
	t.Helper()
	server := miniredis.RunT(t)
	adminPassword := randomString(alphaNumeric, 16)
	server.RequireUserAuth("admin", adminPassword)
	host, port, _ := net.SplitHostPort(server.Addr())
	var dialer net.Dialer
	portNum, _ := net.LookupPort("tcp", port)
	return server, Redis{Dial: dialer.DialContext}, Inputs{
		"host": host, "port": float64(portNum), "username": "admin", "password": adminPassword,
		"creationStatement":   "SET {{username}} {{password}}; EXPIRE {{username}} 3600",
		"renewStatement":      "EXPIRE {{username}} 7200",
		"revocationStatement": "DEL {{username}}",
	}
}

func TestRedisLeaseLifecycle(t *testing.T) {
	ctx := context.Background()
	server, provider, inputs := redisTestSetup(t)
	if err := provider.ValidateConnection(ctx, inputs, ""); err != nil {
		t.Fatal(err)
	}

	issued, err := provider.Create(ctx, CreateRequest{Inputs: inputs, ExpireAt: time.Now().Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	password := issued.Data["DB_PASSWORD"].(string)
	if got, _ := server.Get(issued.EntityID); got != password || len(password) != 64 {
		t.Fatalf("creation statement should have run, got %q", got)
	}
	if _, err := provider.Renew(ctx, inputs, issued.EntityID, time.Now().Add(2*time.Hour), ""); err != nil {
		t.Fatal(err)
	}
	if ttl := server.TTL(issued.EntityID); ttl != 7200*time.Second {
		t.Fatalf("renew statement should have run, ttl %v", ttl)
	}
	if _, err := provider.Revoke(ctx, RevokeRequest{Inputs: inputs, EntityID: issued.EntityID}); err != nil {
		t.Fatal(err)
	}
	if server.Exists(issued.EntityID) {
		t.Fatal("revocation statement should have run")
	}
}

func TestRedisRejectsBadCredentials(t *testing.T) {
	_, provider, inputs := redisTestSetup(t)
	inputs["password"] = "wrong-" + randomString(alphaNumeric, 8)

	err := provider.ValidateConnection(context.Background(), inputs, "")
	if err == nil || !strings.HasPrefix(errText(err), "Failed to connect with provider: ") || strings.Contains(errText(err), inputs["password"].(string)) {
		t.Fatalf("got %v", err)
	}
}

func TestRedisFailedTransactionWritesNothing(t *testing.T) {
	server, provider, inputs := redisTestSetup(t)
	inputs["creationStatement"] = "SET {{username}} {{password}}; INCR {{username}}"
	before := server.Keys()

	_, err := provider.Create(context.Background(), CreateRequest{Inputs: inputs, ExpireAt: time.Now().Add(time.Hour)})
	if err == nil || errText(err) != "Failed to create lease from provider: Redis transaction failed with errors" {
		t.Fatalf("got %v", err)
	}
	if after := server.Keys(); len(after) != len(before) {
		t.Fatalf("keys changed: %v", after)
	}
}

func TestRedisValidateInputsRejectsDisallowedExpressions(t *testing.T) {
	_, _, inputs := redisTestSetup(t)
	inputs["revocationStatement"] = "DEL {{password}}"

	_, err := Redis{}.ValidateInputs(context.Background(), inputs, ValidateMeta{})
	if err == nil || errText(err) != "Template sanitization failed: Redis revoke" {
		t.Fatalf("got %v", err)
	}
}
