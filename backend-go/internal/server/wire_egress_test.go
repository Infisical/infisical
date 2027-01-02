package server

import (
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/infisical/api/internal/platform/config"
)

func TestURLEgressPolicy(t *testing.T) {
	assert.False(t, URLEgressPolicy(&config.Config{}, false).AllowInternal)
	assert.True(t, URLEgressPolicy(&config.Config{}, true).AllowInternal)
	assert.True(t, URLEgressPolicy(&config.Config{AllowInternalIPConnections: true}, false).AllowInternal)
	assert.True(t, URLEgressPolicy(&config.Config{IsDevelopmentMode: true}, false).AllowInternal)
	assert.False(t, URLEgressPolicy(&config.Config{IsTestMode: true}, false).AllowInternal)
	assert.Nil(t, URLEgressPolicy(&config.Config{AllowInternalIPConnections: true}, false).Reserved)
}

func TestHostEgressPolicy(t *testing.T) {
	production := HostEgressPolicy(&config.Config{DynamicSecretAllowInternalIP: true}, true)
	assert.True(t, production.AllowInternal)
	assert.NotNil(t, production.Reserved, "Infisical's own hosts stay refused when internal addresses are allowed")

	assert.False(t, HostEgressPolicy(&config.Config{}, false).AllowInternal)

	for _, cfg := range []*config.Config{{IsDevelopmentMode: true}, {IsTestMode: true}} {
		policy := HostEgressPolicy(cfg, false)
		assert.True(t, policy.AllowInternal)
		assert.Nil(t, policy.Reserved)
	}
}

func TestGatewayEgressPolicy(t *testing.T) {
	policy := GatewayEgressPolicy(&config.Config{AllowInternalIPConnections: true})
	assert.False(t, policy.AllowInternal, "the instance setting does not open loopback or link-local to a gateway address")
	assert.True(t, policy.AllowPrivate)
	assert.NotNil(t, policy.Reserved)
}

func TestInfisicalServiceHosts(t *testing.T) {
	cfg := &config.Config{
		DBConnectionURI:          "postgres://user:pass@db.internal:5432/infisical",
		DBReadReplicas:           []config.DBReadReplica{{DBConnectionURI: "postgres://replica.internal/infisical"}},
		RedisURL:                 "redis://redis.internal:6379",
		AuditLogsDBConnectionURI: "postgres://audit.internal/logs",
	}
	assert.Equal(t, []string{"db.internal", "replica.internal", "redis.internal", "", "audit.internal"}, infisicalServiceHosts(cfg))

	cfg.DBHost = "10.0.0.7"
	assert.Equal(t, "10.0.0.7", infisicalServiceHosts(cfg)[0])
}
