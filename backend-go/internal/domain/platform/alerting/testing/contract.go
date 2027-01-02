package alertingtest

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Fixture struct {
	OrgID, IntegrationID string
}

func RunStoreContract(t *testing.T, st store.Store, fixture Fixture) {
	ctx := t.Context()
	alerts, channels, history, messages := st.Alerts(), st.Channels(), st.History(), st.SlackMessages()
	const kind = "secret.reminder"
	scope := models.Scope{OrgID: fixture.OrgID}
	missing := uuid.NewString()
	absent, err := alerts.Find(ctx, missing, pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, absent)
	absentChannel, err := channels.Find(ctx, missing, pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, absentChannel)
	refs, err := channels.ListAlertsByWorkflowIntegration(ctx, fixture.IntegrationID, pgtx.Primary)
	require.NoError(t, err)
	require.Empty(t, refs)

	one := models.Recipient{Type: models.PrincipalUser, ID: "user-one"}
	two := models.Recipient{Type: models.PrincipalUser, ID: "user-two"}
	email, err := models.NewChannel(&models.ChannelRecord{Scope: scope, Name: "email", Creator: models.Creator{ActorType: "user"},
		Type: models.ChannelEmail, EncryptedConfig: []byte("encrypted"), Recipients: []models.Recipient{two, one}}, nil)
	require.NoError(t, err)
	input := models.AlertRecord{Scope: scope, Creator: models.Creator{ActorType: "user"}, ResourceType: kind,
		ResourceID: new("source"), EventType: "due", TriggerType: models.TriggerEvent, Name: "reminder", Condition: json.RawMessage(`[{"days":1}]`),
		ChannelIDs: []string{email.ID()}}
	alert, err := models.NewAlert(&input, nil)
	require.NoError(t, err)
	created, err := alerts.Create(ctx, alert)
	require.NoError(t, err)
	require.Equal(t, alert.ChannelIDs(), created.ChannelIDs())
	read, err := alerts.Find(ctx, alert.ID(), pgtx.Primary)
	require.NoError(t, err)
	require.JSONEq(t, string(input.Condition), string(read.Record().Condition))
	require.Empty(t, read.ChannelIDs())
	_, err = channels.Create(ctx, email, alert.ID())
	require.NoError(t, err)
	got, err := alerts.ListEnabledForEvent(ctx, store.EventScope{Scope: scope, ResourceType: kind, EventType: "due", ResourceID: new("source")}, pgtx.Primary)
	require.NoError(t, err)
	require.Len(t, got, 1)
	require.Equal(t, []string{email.ID()}, got[0].ChannelIDs())
	count, err := alerts.CountForResource(ctx, scope, kind, "source")
	require.NoError(t, err)
	require.Equal(t, 1, count)
	count, err = alerts.CountInScope(ctx, scope, nil)
	require.NoError(t, err)
	require.Equal(t, 1, count)
	resources, err := alerts.ListResourceIDs(ctx, kind, nil, 10, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, []string{"source"}, resources)
	members, err := alerts.ListRecipientsForResources(ctx, store.ResourceRecipients{ResourceType: kind, ResourceIDs: resources, ChannelType: models.ChannelEmail, PrincipalType: models.PrincipalUser}, pgtx.Primary)
	require.NoError(t, err)
	require.ElementsMatch(t, []store.ResourceRecipient{{ResourceID: "source", PrincipalID: one.ID}, {ResourceID: "source", PrincipalID: two.ID}}, members)
	users, err := channels.ListUserRecipients(ctx, nil, 1, pgtx.Primary)
	require.NoError(t, err)
	require.Len(t, users, 1)
	require.Equal(t, one.ID, users[0].ID)
	users, err = channels.ListUserRecipients(ctx, &store.RecipientPosition{ChannelID: email.ID(), UserID: one.ID}, 1, pgtx.Primary)
	require.NoError(t, err)
	require.Len(t, users, 1)
	require.Equal(t, two.ID, users[0].ID)
	principals, err := channels.ListRecipientsByPrincipals(ctx, []store.PrincipalGroup{{Type: one.Type, IDs: []string{one.ID}}}, pgtx.Primary)
	require.NoError(t, err)
	require.Len(t, principals, 1)
	stale, err := channels.Find(ctx, email.ID(), pgtx.Primary)
	require.NoError(t, err)
	require.NoError(t, channels.DeleteRecipients(ctx, []store.RecipientKey{{ChannelID: email.ID(), Recipient: one}}))
	stale.Rename("renamed")
	updated, err := channels.Save(ctx, stale)
	require.NoError(t, err)
	require.Equal(t, []models.Recipient{two}, updated.Record().Recipients)
	require.NoError(t, channels.DeleteRecipientsByPrincipals(ctx, store.PrincipalGroup{Type: two.Type, IDs: []string{two.ID}}))
	updated, err = channels.Find(ctx, email.ID(), pgtx.Primary)
	require.NoError(t, err)
	require.False(t, updated.Record().Enabled)
	require.Empty(t, updated.Record().Recipients)

	read, err = alerts.FindForUpdate(ctx, alert.ID())
	require.NoError(t, err)
	require.Equal(t, []string{email.ID()}, read.ChannelIDs())
	read.Rename("updated")
	require.NoError(t, read.ReplaceChannels([]string{missing}))
	saved, err := alerts.Save(ctx, read)
	require.NoError(t, err)
	require.Equal(t, "updated", saved.Record().Name)
	require.Equal(t, []string{missing}, saved.ChannelIDs())
	detachedChannels, err := channels.ListByAlertForUpdate(ctx, alert.ID())
	require.NoError(t, err)
	require.Empty(t, detachedChannels)
	require.NoError(t, read.ReplaceChannels([]string{email.ID()}))
	_, err = alerts.Save(ctx, read)
	require.NoError(t, err)
	linked, err := alerts.ListByChannel(ctx, email.ID(), pgtx.Primary)
	require.NoError(t, err)
	require.Len(t, linked, 1)
	require.Equal(t, alert.ID(), linked[0].ID())
	byScope, err := alerts.ListByScope(ctx, store.ScopeFilter{Scope: scope, ResourceType: kind, ResourceID: input.ResourceID}, pgtx.Primary)
	require.NoError(t, err)
	require.Len(t, byScope, 1)
	wide, err := alerts.ListByScope(ctx, store.ScopeFilter{Scope: scope, ResourceType: kind, ScopeWideOnly: true}, pgtx.Primary)
	require.NoError(t, err)
	require.Empty(t, wide)
	duplicate, err := alerts.FindScopedDuplicate(ctx, store.EventScope{Scope: scope, ResourceType: kind, ResourceID: input.ResourceID, EventType: input.EventType}, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, alert.ID(), duplicate.ID())
	selected, err := alerts.ListBySelector(ctx, store.Selector{ResourceType: kind, ResourceIDs: []string{"source"}, OrgID: scope.OrgID}, pgtx.Primary)
	require.NoError(t, err)
	require.Len(t, selected, 1)
	require.NoError(t, alerts.MoveToResource(ctx, kind, "source", "destination"))
	moved, err := alerts.Find(ctx, alert.ID(), pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, "destination", *moved.Record().ResourceID)

	newSlack := func() *models.Channel {
		c, e := models.NewChannel(&models.ChannelRecord{Scope: scope, Creator: models.Creator{ActorType: "user"}, Name: "slack", Type: models.ChannelSlackApp,
			WorkflowIntegrationID: &fixture.IntegrationID, EncryptedConfig: []byte("slack config")}, nil)
		require.NoError(t, e)
		_, e = channels.Create(ctx, c, alert.ID())
		require.NoError(t, e)
		return c
	}
	c1, c2 := newSlack(), newSlack()
	refs, err = channels.ListAlertsByWorkflowIntegration(ctx, fixture.IntegrationID, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, []store.AlertRef{{AlertID: alert.ID()}}, refs)
	all, err := channels.ListByAlerts(ctx, []string{alert.ID(), alert.ID()}, pgtx.Primary)
	require.NoError(t, err)
	require.Len(t, all, 3)
	after := time.Now().Add(-time.Minute)
	historyEntry := models.NewHistoryEntry(alert.ID(), new("event"), models.RunPartial, []models.Delivery{
		{TargetID: "target", ChannelID: new(c1.ID()), ChannelType: models.ChannelSlackApp, Status: models.RunSuccess},
		{TargetID: "target", ChannelID: new(c2.ID()), ChannelType: models.ChannelSlackApp, Status: models.RunFailed},
	})
	require.NoError(t, history.Create(ctx, historyEntry))
	delivered, err := history.ListDeliveredChannelIDsForEvent(ctx, alert.ID(), "event", pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, []string{c1.ID()}, delivered)
	recent, err := history.ListRecentlyAlertedTargets(ctx, alert.ID(), []string{"target"}, after, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, []store.TargetDelivery{{ChannelID: c1.ID(), TargetID: "target"}}, recent)
	recent, err = history.ListRecentlyAlertedTargets(ctx, alert.ID(), nil, after, pgtx.Primary)
	require.NoError(t, err)
	require.Empty(t, recent)
	full, err := history.ListDeliveredTargets(ctx, alert.ID(), []string{c1.ID(), c2.ID()}, []string{"target"}, after, pgtx.Primary)
	require.NoError(t, err)
	require.Empty(t, full)
	full, err = history.ListDeliveredTargets(ctx, alert.ID(), []string{c1.ID()}, []string{"target"}, after, pgtx.Primary)
	require.NoError(t, err)
	require.Len(t, full, 1)
	require.True(t, full[0].DeliveredOnEveryChannelSince)
	latest, err := history.ListLatestRuns(ctx, []string{alert.ID()}, pgtx.Primary)
	require.NoError(t, err)
	require.Len(t, latest, 1)
	require.Equal(t, models.RunPartial, latest[0].Status)
	future := time.Now().Add(time.Minute)
	count, err = history.DeleteBatchOlderThan(ctx, future, 1)
	require.NoError(t, err)
	require.Equal(t, 1, count)
	latest, err = history.ListLatestRuns(ctx, []string{alert.ID()}, pgtx.Primary)
	require.NoError(t, err)
	require.Empty(t, latest)

	for _, c := range []*models.Channel{c1, c2} {
		require.NoError(t, messages.Create(ctx, models.NewSlackMessage(&models.AttachedSlackMessage{OrgID: fixture.OrgID, AlertID: alert.ID(),
			AlertChannelID: c.ID(), WorkflowIntegrationID: fixture.IntegrationID, SlackChannelID: "C1", MessageTS: "123.4", ResourceType: kind,
			TargetID: c.ID(), EncryptedMessage: []byte("posted")})))
	}
	queryMessages := func() []store.MessageWithSource {
		rows, e := messages.ListByTargets(ctx, fixture.OrgID, kind, []string{c1.ID(), c2.ID()}, pgtx.Primary)
		require.NoError(t, e)
		return rows
	}
	rows := queryMessages()
	require.Len(t, rows, 2)
	require.True(t, rows[0].Source.IsMember)
	c2.Disable()
	_, err = channels.Save(ctx, c2)
	require.NoError(t, err)
	require.NoError(t, messages.DetachFromAlerts(ctx, []string{alert.ID()}))
	rows = queryMessages()
	require.Len(t, rows, 1)
	require.True(t, rows[0].Message.IsDetached())
	require.Nil(t, rows[0].Source)
	require.Equal(t, []byte("slack config"), rows[0].Message.Record().DetachedEncryptedConfig)
	count, err = alerts.DeleteByIDs(ctx, []string{alert.ID()})
	require.NoError(t, err)
	require.Equal(t, 1, count)
	require.Len(t, queryMessages(), 1)
	saved, err = alerts.Save(ctx, alert)
	require.NoError(t, err)
	require.Nil(t, saved)
	require.NoError(t, channels.DeleteByIDs(ctx, []string{email.ID()}))
	updated, err = channels.Save(ctx, stale)
	require.NoError(t, err)
	require.Nil(t, updated)
	count, err = messages.DeleteCreatedBefore(ctx, future)
	require.NoError(t, err)
	require.Equal(t, 1, count)
	require.Empty(t, queryMessages())
}
