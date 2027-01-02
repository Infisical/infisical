package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/service"
	"github.com/infisical/api/internal/domain/platform/alerting/store"
	alertingtest "github.com/infisical/api/internal/domain/platform/alerting/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type jsonCipher struct{}

func (jsonCipher) Encrypt(in service.Config) ([]byte, error) { return json.Marshal(in) }
func (jsonCipher) Decrypt(in []byte) (service.Config, error) {
	var c service.Config
	err := json.Unmarshal(in, &c)
	return c, err
}
func (jsonCipher) ForScope(context.Context, models.Scope) (service.Cipher, error) {
	return jsonCipher{}, nil
}

type sender struct {
	count int
	fail  bool
}

func (s *sender) SecretFields() []string { return []string{"token"} }
func (s *sender) Parse(c service.Config) (service.Config, error) {
	if c["token"] == "invalid" {
		return nil, errors.New("refused config")
	}
	return c, nil
}
func (s *sender) Send(_ context.Context, in service.SendInput) (service.SendResult, error) {
	s.count++
	if s.fail {
		return service.SendResult{Error: "refused delivery"}, nil
	}
	return service.SendResult{Success: true}, nil
}

type cooldown struct{ calls int }

func (c *cooldown) Claim(context.Context, string, string, models.ChannelType) (bool, int64, error) {
	c.calls++
	return c.calls == 1, 30, nil
}
func provider() *service.Provider {
	return &service.Provider{
		ResourceType: "example", ExemptFromScopeAlertLimit: true, SupportsScopeWideAlerts: true,
		AssertPermission: func(context.Context, *auth.Identity, models.PermissionAction, service.ResourceScope) error {
			return nil
		},
		AssertResourceInScope: func(context.Context, service.ResourceScope) error { return nil },
		Events:                []service.Event{{Key: "scheduled", Trigger: models.TriggerScheduled, ParseCondition: func(r json.RawMessage) (json.RawMessage, error) { return r, nil }}},
		FindScheduledTargets: func(context.Context, service.TargetQuery) ([]service.Target, error) {
			return []service.Target{{ID: "target", Title: "Target"}}, nil
		},
		BuildPayload: func(_ context.Context, a models.AlertRecord, targets []service.Target) (service.Payload, error) {
			return service.Payload{Alert: service.PayloadAlert{ID: a.ID, OrgID: a.OrgID}, Items: targets}, nil
		},
	}
}
func setup(t *testing.T, p *service.Provider) (*service.Service, *alertingtest.FakeStore, *auth.Identity, *sender, *cooldown) {
	t.Helper()
	st := alertingtest.NewFakeStore()
	reg := service.NewRegistry()
	require.NoError(t, reg.Register(p))
	reg.Seal()
	send := &sender{}
	cd := &cooldown{}
	svc := service.New(nil, &service.Deps{Stores: st, Tx: pgtx.NewInMemoryRunner[store.Store](st, st.Snapshot), Registry: reg, Ciphers: jsonCipher{}, Senders: map[models.ChannelType]service.Sender{models.ChannelWebhook: send}, Cooldown: cd})
	return svc, st, &auth.Identity{OrgID: uuid.New(), ActorID: uuid.New(), Actor: auth.ActorType("user")}, send, cd
}
func input() service.CreateInput {
	return service.CreateInput{Name: "name", ResourceType: "example", EventType: "scheduled", Channels: []service.ChannelInput{{Name: new("hook"), Type: models.ChannelWebhook, Config: service.Config{"token": "secret"}}}}
}
func TestRegistryValidationAndSources(t *testing.T) {
	registry := service.NewRegistry()
	p := provider()
	p.FindScheduledTargets = nil
	require.ErrorContains(t, registry.Register(p), "findScheduledTargets")
	require.Empty(t, registry.ResourceTypes())
	require.ErrorContains(t, func() error { _, err := registry.Require("missing"); return err }(), "No alert provider")
	p = provider()
	source := service.EventRef{ResourceType: "source", EventKey: "happened"}
	p.Events = append(p.Events, service.Event{Key: "sourced", Trigger: models.TriggerEvent, Source: &source})
	p.FindEventTargets = p.FindScheduledTargets
	require.NoError(t, registry.Register(p))
	require.Equal(t, []service.EventRef{{ResourceType: "example", EventKey: "sourced"}}, registry.FindEventsBySource(source))
	require.ErrorContains(t, registry.Register(p), "already registered")
	registry.Seal()
	require.ErrorContains(t, registry.Register(&service.Provider{ResourceType: "other"}), "sealed")
}
func TestAlertWritesAndRejection(t *testing.T) {
	ctx := context.Background()
	p := provider()
	var actions []models.PermissionAction
	p.AssertPermission = func(_ context.Context, _ *auth.Identity, a models.PermissionAction, _ service.ResourceScope) error {
		actions = append(actions, a)
		return nil
	}
	svc, _, actor, _, _ := setup(t, p)
	in := input()
	view, err := svc.Create(ctx, actor, &in)
	require.NoError(t, err)
	require.Len(t, view.Channels, 1)
	require.Equal(t, service.Config{"hasToken": true}, view.Channels[0].Config)
	id := view.ID
	ch := view.Channels[0]
	_, err = svc.Update(ctx, actor, id, service.UpdateInput{Name: new("not saved"), Channels: []service.ChannelInput{{ID: ch.ID, Config: service.Config{"token": "invalid"}}}})
	require.ErrorContains(t, err, "refused config")
	still, err := svc.Get(ctx, actor, id)
	require.NoError(t, err)
	require.Equal(t, view, still)
	updated, err := svc.Update(ctx, actor, id, service.UpdateInput{Name: new("updated"), Channels: []service.ChannelInput{{ID: ch.ID, Name: new("renamed")}}})
	require.NoError(t, err)
	require.Equal(t, "updated", updated.Name)
	require.Equal(t, "renamed", updated.Channels[0].Name)
	_, err = svc.Delete(ctx, actor, id)
	require.NoError(t, err)
	result, err := svc.List(ctx, actor, service.ListInput{ResourceType: "example"})
	require.NoError(t, err)
	require.Equal(t, []service.AlertView{}, result)
	require.Equal(t, []models.PermissionAction{models.PermissionCreate, models.PermissionEdit, models.PermissionRead, models.PermissionEdit, models.PermissionDelete, models.PermissionRead}, actions)
}
func TestChannelTestValidatesBeforeClaim(t *testing.T) {
	ctx := context.Background()
	svc, _, actor, sender, cooldown := setup(t, provider())
	in := service.TestChannelInput{ResourceType: "example", Channel: input().Channels[0]}
	in.Channel.Config = service.Config{"token": "invalid"}
	_, err := svc.TestChannel(ctx, actor, in)
	require.ErrorContains(t, err, "refused config")
	require.Zero(t, cooldown.calls)
	require.Zero(t, sender.count)
	in.Channel.Config = nil
	first, err := svc.TestChannel(ctx, actor, in)
	require.NoError(t, err)
	require.True(t, first.Success)
	require.Equal(t, 1, first.DeliveredTo)
	next, err := svc.TestChannel(ctx, actor, in)
	require.NoError(t, err)
	require.EqualValues(t, 30, next.RetryAfterSeconds)
	require.Equal(t, 1, sender.count)
}
func TestScheduledDispatchRecordsAndDeduplicates(t *testing.T) {
	ctx := context.Background()
	svc, st, actor, send, _ := setup(t, provider())
	dispatch := service.NewDispatch(service.DispatchDeps{Alerts: svc})
	in := input()
	a, err := svc.Create(ctx, actor, &in)
	require.NoError(t, err)
	first, err := dispatch.RunJob(ctx, a.ID, time.Time{})
	require.NoError(t, err)
	require.Equal(t, service.DeliverySuccess, first)
	next, err := dispatch.RunJob(ctx, a.ID, time.Time{})
	require.NoError(t, err)
	require.Equal(t, service.AllDeduped, next)
	require.Equal(t, 1, send.count)
	history, err := st.History().ListLatestRuns(ctx, []string{a.ID}, pgtx.Primary)
	require.NoError(t, err)
	require.Len(t, history, 1)
	require.Equal(t, models.RunSuccess, history[0].Status)
	missing, err := dispatch.RunJob(ctx, uuid.NewString(), time.Time{})
	require.NoError(t, err)
	require.Equal(t, service.AlertMissing, missing)
}

type slackCheck struct{ err error }

func (c slackCheck) AssertCanRead(context.Context, *auth.Identity, string) error { return c.err }

type liveProjects map[string]bool

func (p liveProjects) ListLiveProjectIDs(context.Context, []string, pgtx.ReadFrom) (map[string]bool, error) {
	return p, nil
}

func TestCountAlertsBySlackIntegration(t *testing.T) {
	ctx := context.Background()
	st := alertingtest.NewFakeStore()
	actor := &auth.Identity{OrgID: uuid.New()}
	integration, active, removed := uuid.NewString(), uuid.NewString(), uuid.NewString()
	for _, project := range []*string{nil, &active, &removed} {
		scope := models.Scope{OrgID: actor.OrgID.String(), ProjectID: project}
		channels := make([]*models.Channel, 0, 2)
		ids := make([]string, 0, 2)
		for range 2 {
			ch, err := models.NewChannel(&models.ChannelRecord{Scope: scope, Name: "Slack", Type: models.ChannelSlackApp, WorkflowIntegrationID: &integration}, nil)
			require.NoError(t, err)
			channels = append(channels, ch)
			ids = append(ids, ch.ID())
		}
		a, err := models.NewAlert(&models.AlertRecord{Scope: scope, ResourceType: "example", EventType: "scheduled", TriggerType: models.TriggerScheduled, Name: "Alert", ChannelIDs: ids}, nil)
		require.NoError(t, err)
		_, err = st.Alerts().Create(ctx, a)
		require.NoError(t, err)
		for _, ch := range channels {
			_, err := st.Channels().Create(ctx, ch, a.ID())
			require.NoError(t, err)
		}
	}
	svc := service.New(nil, &service.Deps{Stores: st, Slack: slackCheck{}, Projects: liveProjects{active: true}})
	count, err := svc.CountAlertsBySlackIntegration(ctx, actor, integration)
	require.NoError(t, err)
	require.Equal(t, 2, count)
	count, err = svc.CountAlertsBySlackIntegration(ctx, actor, uuid.NewString())
	require.NoError(t, err)
	require.Zero(t, count)
	svc = service.New(nil, &service.Deps{Slack: slackCheck{err: errors.New("access denied")}})
	_, err = svc.CountAlertsBySlackIntegration(ctx, actor, integration)
	require.EqualError(t, err, "access denied")
}

func TestEventConsumerRejectsInvalidPayloadAndRetriesDelivery(t *testing.T) {
	ctx := context.Background()
	p := provider()
	p.Events[0].Trigger = models.TriggerEvent
	p.FindEventTargets = p.FindScheduledTargets
	svc, _, actor, send, _ := setup(t, p)
	consumer := service.NewEventConsumer(service.NewDispatch(service.DispatchDeps{Alerts: svc}))
	require.True(t, consumer.SubscribesTo("scheduled"))
	require.Empty(t, consumer.Handle(ctx, nil))
	invalid := consumer.Handle(ctx, []service.OutboxEvent{{ID: "invalid", Type: "scheduled", Data: json.RawMessage("{}")}})
	require.Equal(t, service.Failed, invalid[0].Status)
	require.Zero(t, send.count)
	in := input()
	_, err := svc.Create(ctx, actor, &in)
	require.NoError(t, err)
	raw, err := json.Marshal(map[string]any{"orgId": actor.OrgID, "resourceType": "example", "targetIds": []string{"target"}})
	require.NoError(t, err)
	event := service.OutboxEvent{ID: uuid.NewString(), Type: "scheduled", Time: time.Now().Add(time.Second), Data: raw}
	send.fail = true
	require.Equal(t, service.Retry, consumer.Handle(ctx, []service.OutboxEvent{event})[0].Status)
	send.fail = false
	require.Equal(t, service.Delivered, consumer.Handle(ctx, []service.OutboxEvent{event})[0].Status)
	require.Equal(t, service.Delivered, consumer.Handle(ctx, []service.OutboxEvent{event})[0].Status)
	require.Equal(t, 2, send.count)
}
