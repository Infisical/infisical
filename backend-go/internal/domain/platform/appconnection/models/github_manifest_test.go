package models

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestGitHubManifestState(t *testing.T) {
	now := time.Unix(1000, 0)
	input := GitHubManifestRecord{ActorType: "user", ActorID: uuid.NewString(), AuthMethod: new("email")}
	state := NewGitHubManifestState(&input)
	record := state.Record()
	require.NotEqual(t, uuid.Nil, record.ID)
	require.Equal(t, input.ActorID, record.ActorID)
	require.Equal(t, "email", *record.AuthMethod)
	require.Equal(t, 600*time.Second, state.Remaining(now))

	input.ActorType = "identity"
	identityState := NewGitHubManifestState(&input)
	require.Nil(t, identityState.Record().AuthMethod)

	_, err := RestoreGitHubManifestState(&input, now)
	require.ErrorContains(t, err, "Invalid or expired GitHub manifest state.")
	_, err = RestoreGitHubManifestState(&record, time.Time{})
	require.ErrorContains(t, err, "Invalid or expired GitHub manifest state.")
	state, err = RestoreGitHubManifestState(&record, now.Add(10*time.Second))
	require.NoError(t, err)
	require.Equal(t, 10*time.Second, state.Remaining(now))
	require.Equal(t, time.Second, state.Remaining(now.Add(11*time.Second)))
}
