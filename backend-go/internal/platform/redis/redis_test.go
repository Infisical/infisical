package redis

import (
	"testing"

	"github.com/infisical/api/internal/platform/config"
)

func TestReadReplicaConfig_StandaloneKeepsCredentialsAndDatabase(t *testing.T) {
	cfg := &config.Config{RedisURL: "rediss://user:pw@primary.internal:6379/2"}
	got, err := readReplicaConfig(cfg, config.RedisHostPort{Host: "replica.internal", Port: 6380})
	if err != nil {
		t.Fatalf("readReplicaConfig: %v", err)
	}
	if got.RedisURL != "rediss://user:pw@replica.internal:6380/2" {
		t.Errorf("RedisURL = %s", got.RedisURL)
	}
	if cfg.RedisURL != "rediss://user:pw@primary.internal:6379/2" {
		t.Error("the primary's config was changed")
	}
}

func TestReadReplicaConfig_SentinelAndClusterReplaceHosts(t *testing.T) {
	replica := config.RedisHostPort{Host: "replica.internal", Port: 26380}

	sentinel, err := readReplicaConfig(&config.Config{
		ParsedRedisSentinelHosts: []config.RedisHostPort{{Host: "s1", Port: 26379}, {Host: "s2", Port: 26379}},
	}, replica)
	if err != nil {
		t.Fatalf("readReplicaConfig: %v", err)
	}
	if len(sentinel.ParsedRedisSentinelHosts) != 1 || sentinel.ParsedRedisSentinelHosts[0] != replica {
		t.Errorf("sentinel hosts = %+v", sentinel.ParsedRedisSentinelHosts)
	}

	cluster, err := readReplicaConfig(&config.Config{
		ParsedRedisClusterHosts: []config.RedisHostPort{{Host: "c1", Port: 6379}},
	}, replica)
	if err != nil {
		t.Fatalf("readReplicaConfig: %v", err)
	}
	if len(cluster.ParsedRedisClusterHosts) != 1 || cluster.ParsedRedisClusterHosts[0] != replica {
		t.Errorf("cluster hosts = %+v", cluster.ParsedRedisClusterHosts)
	}
}

func TestNewReadReplicaClients_NoReplicasConfigured(t *testing.T) {
	clients, err := NewReadReplicaClients(&config.Config{RedisURL: "redis://localhost:6379"})
	if err != nil || len(clients) != 0 {
		t.Errorf("clients = %v, err = %v", clients, err)
	}
}
