package keystore

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

func TestPrefixes_MatchTypeScriptKeys(t *testing.T) {
	assert.Equal(t, "app-connection-concurrency-c1", PrefixAppConnectionConcurrentJobs("c1", ""))
	assert.Equal(t, "app-connection-concurrency-c1-host.example", PrefixAppConnectionConcurrentJobs("c1", "Host.Example"))
	assert.Equal(t, "app-connection-command-mutex-c1-h", PrefixAppConnectionCommandLock("c1", "H"))
	assert.Equal(t, "signing-activity-trend:p1:7d:all", PrefixSigningActivityTrend("p1", "7d", ""))
	assert.Equal(t, "signing-activity-trend:p1:7d:s1", PrefixSigningActivityTrend("p1", "7d", "s1"))
	assert.Equal(t, "secret-manager:*", PrefixSecretManagerCachePattern)
	assert.Equal(t,
		"secret-manager:p1:secrets_v2-dal:v3:get-secrets-service-layer-zstd:actor-fp-ph-rh",
		PrefixSecretsServiceLayerCache(SecretsServiceLayerCacheKey{
			ProjectID: "p1", Version: 3, ActorID: "actor", PermissionFingerprint: "fp", PermissionHash: "ph", RequestParamsHash: "rh",
		}))
}

func TestAdvisoryLockHashText_MatchesTypeScript(t *testing.T) {
	// Expected values computed with backend/src/lib/crypto/hashtext.ts.
	assert.EqualValues(t, -834805370, HashText("create-project:abc"))
	assert.EqualValues(t, 834805370, AdvisoryLockHashText("create-project:abc"))
	assert.EqualValues(t, 2078658446, AdvisoryLockHashText("org-invite-seats:é-ü-日本"))
	assert.EqualValues(t, 120, AdvisoryLockHashText("x"))
}

func TestTrimMinID_InclusiveBumpsSequence(t *testing.T) {
	assert.Equal(t, "5-3", trimMinID("5-3", false))
	assert.Equal(t, "5-4", trimMinID("5-3", true))
}

func TestApplyJitter_StaysWithinBounds(t *testing.T) {
	for range 200 {
		got := applyJitter(time.Second, 200*time.Millisecond)
		assert.GreaterOrEqual(t, got, 800*time.Millisecond)
		assert.Less(t, got, 1200*time.Millisecond)
	}
	assert.Equal(t, time.Duration(0), applyJitter(0, 0))
}
