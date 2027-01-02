package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	events "github.com/infisical/api/internal/domain/platform/events/service"
	"github.com/infisical/api/internal/domain/platform/groupexit/service"
	"github.com/infisical/api/internal/domain/platform/groupexit/store"
	groupexittest "github.com/infisical/api/internal/domain/platform/groupexit/testing"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type call struct {
	orgID  uuid.UUID
	actors service.Actors
}

func event(t *testing.T, eventType string, data any) events.Event {
	raw, err := json.Marshal(data)
	require.NoError(t, err)
	return events.Event{ID: uuid.New(), Type: eventType, Data: raw}
}

func recordingConsumer(fail func(uuid.UUID) error) (*service.Consumer, *[]call) {
	calls := &[]call{}
	return service.NewConsumer("test", slog.Default(), func(_ context.Context, orgID uuid.UUID, actors service.Actors) error {
		*calls = append(*calls, call{orgID, actors})
		if fail != nil {
			return fail(orgID)
		}
		return nil
	}), calls
}

func TestConsumerSubscribesToGroupAndOrgMembershipRemovalsOnly(t *testing.T) {
	consumer, _ := recordingConsumer(nil)
	require.True(t, consumer.SubscribesTo(service.GroupMembershipRemovedEvent))
	require.True(t, consumer.SubscribesTo(service.OrgMembershipRemovedEvent))
	require.False(t, consumer.SubscribesTo("other"))
}

func TestConsumerCleansEachOrgInActorBatchesSplitByKind(t *testing.T) {
	consumer, calls := recordingConsumer(nil)
	orgID, identityID := uuid.New(), uuid.New()
	var members []map[string]any
	var users []uuid.UUID
	for range service.ActorsPerCleanupTx {
		id := uuid.New()
		users = append(users, id)
		members = append(members, map[string]any{"actorType": "user", "actorId": id})
	}
	members = append(members, map[string]any{"actorType": "identity", "actorId": identityID})

	results, err := consumer.Handle(context.Background(), []events.Event{event(t, service.GroupMembershipRemovedEvent,
		map[string]any{"groupId": uuid.New(), "orgIds": []uuid.UUID{orgID}, "members": members})})

	require.NoError(t, err)
	require.Equal(t, eventmodels.ResultDelivered, results[0].Status)
	require.Equal(t, []call{
		{orgID, service.Actors{UserIDs: users, IdentityIDs: []uuid.UUID{}}},
		{orgID, service.Actors{UserIDs: []uuid.UUID{}, IdentityIDs: []uuid.UUID{identityID}}},
	}, *calls)
}

func TestConsumerCleansTheOneOrgOfAnOrgMembershipRemoval(t *testing.T) {
	consumer, calls := recordingConsumer(nil)
	orgID, identityID := uuid.New(), uuid.New()

	_, err := consumer.Handle(context.Background(), []events.Event{event(t, service.OrgMembershipRemovedEvent,
		map[string]any{"orgId": orgID, "actorType": "identity", "actorId": identityID})})

	require.NoError(t, err)
	require.Equal(t, []call{{orgID, service.Actors{UserIDs: []uuid.UUID{}, IdentityIDs: []uuid.UUID{identityID}}}}, *calls)
}

func TestConsumerRetriesWhenOneOrgFailsAfterCleaningTheOthers(t *testing.T) {
	failing, other := uuid.New(), uuid.New()
	consumer, calls := recordingConsumer(func(orgID uuid.UUID) error {
		if orgID == failing {
			return errors.New("lock timeout")
		}
		return nil
	})

	results, err := consumer.Handle(context.Background(), []events.Event{event(t, service.GroupMembershipRemovedEvent,
		map[string]any{"groupId": uuid.New(), "orgIds": []uuid.UUID{failing, other},
			"members": []map[string]any{{"actorType": "user", "actorId": uuid.New()}}})})

	require.NoError(t, err)
	require.Equal(t, eventmodels.ResultRetry, results[0].Status)
	require.Equal(t, "org "+failing.String()+": lock timeout", results[0].Error)
	require.Len(t, *calls, 2)
}

func TestConsumerFailsAnUnreadableEventWithoutRetrying(t *testing.T) {
	consumer, calls := recordingConsumer(nil)

	results, err := consumer.Handle(context.Background(), []events.Event{event(t, service.OrgMembershipRemovedEvent,
		map[string]any{"orgId": "not-a-uuid"})})

	require.NoError(t, err)
	require.Equal(t, eventmodels.ResultFailed, results[0].Status)
	require.Contains(t, results[0].Error, "Unreadable group exit event: ")
	require.Empty(t, *calls)
	require.Error(t, consumer.ValidateData(service.OrgMembershipRemovedEvent, json.RawMessage(`{"orgId":"x"}`)))
}

type recordedGrants struct {
	closed []uuid.UUID
	err    error
}

func (g *recordedGrants) CloseDeletedPrivilegeGrants(_ context.Context, _ *pgtx.Tx, ids []uuid.UUID) error {
	g.closed = append(g.closed, ids...)
	return g.err
}

func newService(fake *groupexittest.FakeStore, grants *recordedGrants) *service.Service {
	return service.New(context.Background(), slog.Default(), &service.Deps{
		Store: fake, Tx: pgtx.NewInMemoryRunner[store.Store](fake, fake.Snapshot), Grants: grants,
	})
}

func TestCleanupPrivilegesLocksThenReapsAndClosesTheirGrants(t *testing.T) {
	fake, grants := groupexittest.NewFakeStore(), &recordedGrants{}
	org := fake.NewOrg()
	project := fake.NewProject(org)
	user, identity, grant := uuid.New(), uuid.New(), uuid.New()
	fake.AddPrivilege(project, user, &grant)

	err := newService(fake, grants).CleanupPrivileges(context.Background(), org,
		service.Actors{UserIDs: []uuid.UUID{user}, IdentityIDs: []uuid.UUID{identity}})

	require.NoError(t, err)
	require.Equal(t, [][]uuid.UUID{{user, identity}}, fake.Locked)
	require.Equal(t, 0, fake.CountPrivileges(user))
	require.Equal(t, []uuid.UUID{grant}, grants.closed)
}

func TestCleanupPrivilegesLeavesPrivilegesWhenClosingGrantsFails(t *testing.T) {
	fake, grants := groupexittest.NewFakeStore(), &recordedGrants{err: errors.New("grant store down")}
	org := fake.NewOrg()
	project := fake.NewProject(org)
	user, grant := uuid.New(), uuid.New()
	fake.AddPrivilege(project, user, &grant)

	err := newService(fake, grants).CleanupPrivileges(context.Background(), org, service.Actors{UserIDs: []uuid.UUID{user}})

	require.Error(t, err)
	require.Equal(t, 1, fake.CountPrivileges(user))
}

func TestCleanupDoesNothingForADeletedOrg(t *testing.T) {
	fake := groupexittest.NewFakeStore()
	project := fake.NewProject(uuid.New())
	user := uuid.New()
	fake.AddProjectKey(project, user)

	err := newService(fake, &recordedGrants{}).CleanupProjectKeys(context.Background(), uuid.New(), service.Actors{UserIDs: []uuid.UUID{user}})

	require.NoError(t, err)
	require.Empty(t, fake.Locked)
	require.Equal(t, 1, fake.CountProjectKeys(user))
}

func TestCleanupProjectKeysSkipsIdentities(t *testing.T) {
	fake := groupexittest.NewFakeStore()
	org := fake.NewOrg()

	err := newService(fake, &recordedGrants{}).CleanupProjectKeys(context.Background(), org, service.Actors{IdentityIDs: []uuid.UUID{uuid.New()}})

	require.NoError(t, err)
	require.Empty(t, fake.Locked)
}

func TestCleanupAgentVaultValuesKeepsValuesOfMembersWhoStillReachTheProject(t *testing.T) {
	fake := groupexittest.NewFakeStore()
	org := fake.NewOrg()
	project := fake.NewProject(org)
	left, stays := uuid.New(), uuid.New()
	fake.AddProjectMember(project, stays)
	fake.AddPersonalValue(project, left)
	fake.AddPersonalValue(project, stays)

	err := newService(fake, &recordedGrants{}).CleanupAgentVaultValues(context.Background(), org,
		service.Actors{UserIDs: []uuid.UUID{left, stays}})

	require.NoError(t, err)
	require.Equal(t, 0, fake.CountPersonalValues(left))
	require.Equal(t, 1, fake.CountPersonalValues(stays))
}
