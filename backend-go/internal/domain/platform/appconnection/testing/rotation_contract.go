package appconnectiontest

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func RunRotationStoreContract(t *testing.T, connections store.Store, rotations store.CredentialRotationStore, orgID uuid.UUID) {
	t.Helper()
	ctx := t.Context()
	missing, err := rotations.FindByConnection(ctx, uuid.New(), pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, missing)
	missing, err = rotations.FindByID(ctx, uuid.New(), pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, missing)

	connection, err := models.New(models.NewInput{
		Name: "rotation-test", Scope: models.Scope{OrgID: orgID}, Provider: models.ProviderAnthropic,
		Method: "api-key", EncryptedCredentials: []byte("ciphertext"), IsAutoRotationEnabled: true,
	})
	require.NoError(t, err)
	connection, err = connections.Insert(ctx, connection)
	require.NoError(t, err)

	now := time.Date(2030, time.March, 5, 18, 12, 0, 0, time.UTC)
	schedule, err := models.NewRotationSchedule(7, models.RotateAtUTC{Hours: 3, Minutes: 31})
	require.NoError(t, err)
	rotation, err := models.NewCredentialRotation(&models.CredentialRotationRecord{
		ConnectionID: connection.ID(), Strategy: models.RotationStrategyAzureClientSecret,
		EncryptedConfig: []byte("config"), EncryptedGenerated: []byte("generated"), Schedule: schedule,
	}, now, models.RotationTiming{})
	require.NoError(t, err)
	rotation, err = rotations.Insert(ctx, rotation)
	require.NoError(t, err)
	_, err = rotations.Insert(ctx, rotation)
	require.Error(t, err)
	record := rotation.Record()

	found, err := rotations.FindByConnection(ctx, connection.ID(), pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, record, found.Record())
	due, err := rotations.ListDue(ctx, record.NextRotationAt.Add(-time.Second))
	require.NoError(t, err)
	require.Empty(t, due)
	due, err = rotations.ListDue(ctx, *record.NextRotationAt)
	require.NoError(t, err)
	require.Len(t, due, 1)
	require.Equal(t, record.ID, due[0].Record().ID)
	connection.DisableAutoRotation()
	_, err = connections.Save(ctx, connection, nil)
	require.NoError(t, err)
	due, err = rotations.ListDue(ctx, *record.NextRotationAt)
	require.NoError(t, err)
	require.Empty(t, due)

	found.RecordFailure(models.RotationOutcome{Now: now, JobID: "job", Enabled: true}, []byte("message"))
	require.NoError(t, rotations.Save(ctx, found))
	found, err = rotations.FindByID(ctx, record.ID, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, models.RotationStatusFailed, found.Record().Status)
	require.Equal(t, []byte("message"), found.Record().EncryptedMessage)
	require.Equal(t, record.Schedule, found.Record().Schedule)
	found.Pause()
	require.NoError(t, rotations.Save(ctx, found))
	found, err = rotations.FindByID(ctx, record.ID, pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, found.Record().NextRotationAt)
	require.Equal(t, []byte("message"), found.Record().EncryptedMessage)

	_, err = connections.Delete(ctx, connection.ID())
	require.NoError(t, err)
	found, err = rotations.FindByID(ctx, record.ID, pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, found)
}
