package models_test

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
)

func TestUpgradePrivilegeSystem(t *testing.T) {
	at := time.Now()

	t.Run("records who upgraded and when", func(t *testing.T) {
		org := models.Restore(models.Record{ID: uuid.New()})

		require.NoError(t, org.UpgradePrivilegeSystem("ada@example.com", at))

		record := org.Record()
		require.True(t, org.UsesNewPrivilegeSystem())
		require.Equal(t, "ada@example.com", *record.PrivilegeUpgradeInitiatedByUsername)
		require.Equal(t, at, *record.PrivilegeUpgradeInitiatedAt)
	})

	t.Run("refuses an organization already upgraded and keeps who upgraded it", func(t *testing.T) {
		first := "first@example.com"
		org := models.Restore(models.Record{ID: uuid.New(), ShouldUseNewPrivilegeSystem: true, PrivilegeUpgradeInitiatedByUsername: &first})

		err := org.UpgradePrivilegeSystem("ada@example.com", at)

		require.EqualError(t, err, "Privilege system already upgraded")
		require.Equal(t, "first@example.com", *org.Record().PrivilegeUpgradeInitiatedByUsername)
	})
}

func TestRootID(t *testing.T) {
	rootID, subID := uuid.New(), uuid.New()

	require.Equal(t, rootID, models.Restore(models.Record{ID: rootID}).RootID())
	sub := models.Restore(models.Record{ID: subID, RootOrgID: &rootID})
	require.Equal(t, rootID, sub.RootID())
	require.True(t, sub.IsSubOrg())
}
