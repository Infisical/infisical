//go:build integration

package store_test

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/store"
	alertingtest "github.com/infisical/api/internal/domain/platform/alerting/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresRollsBackAlertAndMembershipUpdate(t *testing.T) {
	db := pgtest.New(t)
	ctx := t.Context()
	orgID := pgtest.NewOrg(t, db)
	runner := pgtx.NewRunner(db, store.NewPostgres)
	channel, err := models.NewChannel(&models.ChannelRecord{Scope: models.Scope{OrgID: orgID},
		Creator: models.Creator{ActorType: "user"}, Name: "webhook", Type: models.ChannelWebhook, EncryptedConfig: []byte("encrypted")}, nil)
	require.NoError(t, err)
	alert, err := models.NewAlert(&models.AlertRecord{Scope: models.Scope{OrgID: orgID}, Creator: models.Creator{ActorType: "user"},
		Name: "original", ResourceType: "reminder", EventType: "due", TriggerType: models.TriggerEvent, ChannelIDs: []string{channel.ID()}}, nil)
	require.NoError(t, err)
	require.NoError(t, runner.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if _, err := st.Alerts().Create(ctx, alert); err != nil {
			return err
		}
		_, err := st.Channels().Create(ctx, channel, alert.ID())
		return err
	}))
	st := store.NewPostgres(pgtx.PoolConn(db))
	before, err := st.Alerts().Find(ctx, alert.ID(), pgtx.Primary)
	require.NoError(t, err)
	later := errors.New("later write failed")
	err = runner.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		edit, err := st.Alerts().FindForUpdate(ctx, alert.ID())
		if err != nil {
			return err
		}
		edit.Rename("uncommitted")
		if err := edit.ReplaceChannels([]string{uuid.NewString()}); err != nil {
			return err
		}
		if _, err := st.Alerts().Save(ctx, edit); err != nil {
			return err
		}
		return later
	})
	require.ErrorIs(t, err, later)
	after, err := st.Alerts().Find(ctx, alert.ID(), pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, before.Record(), after.Record())
}

func TestPostgresStoreContract(t *testing.T) {
	db := pgtest.New(t)
	orgID := pgtest.NewOrg(t, db)
	integrationID := uuid.NewString()
	_, err := db.Primary().Exec(t.Context(), `INSERT INTO workflow_integrations (id,integration,slug,"orgId") VALUES ($1,'slack','alerting',$2)`, integrationID, orgID)
	require.NoError(t, err)
	require.NoError(t, pgtx.NewRunner(db, store.NewPostgres).Run(t.Context(), func(_ context.Context, st store.Store, _ *pgtx.Tx) error {
		alertingtest.RunStoreContract(t, st, alertingtest.Fixture{OrgID: orgID, IntegrationID: integrationID})
		return nil
	}))
}

func TestPostgresRollsBackChannelAndRecipientsWhenMembershipFails(t *testing.T) {
	db := pgtest.New(t)
	orgID := pgtest.NewOrg(t, db)
	ch, err := models.NewChannel(&models.ChannelRecord{Scope: models.Scope{OrgID: orgID}, Creator: models.Creator{ActorType: "user"},
		Name: "email", Type: models.ChannelEmail, EncryptedConfig: []byte("ciphertext"), Recipients: []models.Recipient{{Type: models.PrincipalUser, ID: "recipient"}}}, nil)
	require.NoError(t, err)
	err = pgtx.NewRunner(db, store.NewPostgres).Run(t.Context(), func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		_, err := st.Channels().Create(ctx, ch, uuid.NewString())
		return err
	})
	require.Error(t, err)
	row, err := store.NewPostgres(pgtx.PoolConn(db)).Channels().Find(t.Context(), ch.ID(), pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, row)
	var recipients int
	require.NoError(t, db.Primary().QueryRow(t.Context(), `SELECT count(*) FROM alert_channel_recipients WHERE "channelId"=$1`, ch.ID()).Scan(&recipients))
	require.Zero(t, recipients)
}
