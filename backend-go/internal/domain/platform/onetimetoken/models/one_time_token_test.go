package models

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestPolicyFor(t *testing.T) {
	policy, ok := PolicyFor(TokenTypeEmailMFA)
	require.True(t, ok)
	require.True(t, policy.Format.IsSixDigit())
	require.Equal(t, 5*time.Minute, policy.Lifetime)
	require.Equal(t, 3, *policy.TriesLeft)

	policy, ok = PolicyFor(TokenTypePasswordReset)
	require.True(t, ok)
	require.Equal(t, 32, policy.Format.HexBytes)
	require.Equal(t, 24*time.Hour, policy.Lifetime)
	require.Nil(t, policy.TriesLeft)

	_, ok = PolicyFor("unknown")
	require.False(t, ok)
}

func TestOneTimeToken(t *testing.T) {
	now := time.Now()
	require.True(t, Restore(Record{ExpiresAt: now.Add(-time.Second)}).IsExpired(now))
	require.False(t, Restore(Record{ExpiresAt: now.Add(time.Second)}).IsExpired(now))

	require.Equal(t, AttemptsUnlimited, Restore(Record{}).FailedAttemptOutcome())
	require.Equal(t, AttemptsExhausted, Restore(Record{TriesLeft: tries(1)}).FailedAttemptOutcome())
	require.Equal(t, AttemptsExhausted, Restore(Record{TriesLeft: tries(0)}).FailedAttemptOutcome())
	require.Equal(t, AttemptsDecremented, Restore(Record{TriesLeft: tries(2)}).FailedAttemptOutcome())
}
