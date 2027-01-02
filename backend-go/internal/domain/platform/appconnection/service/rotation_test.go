package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/domain/platform/appconnection/service"
	appconnectiontest "github.com/infisical/api/internal/domain/platform/appconnection/testing"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/platform/queue/queuetest"
)

const rotatingProvider = models.ProviderAzureClientSecrets

func init() {
	registry.Register(registry.Definition{
		App: rotatingProvider, SupportsCredentialRotation: true, RotatingMethod: "client-secret",
		Methods: []registry.Method{{Method: "client-secret", RotationStrategy: models.RotationStrategyAzureClientSecret}},
		Validate: func(_ context.Context, _ *registry.Deps, in *registry.ValidateInput) (models.Credentials, error) {
			return in.Credentials, nil
		},
	})
}

type rotationLocker struct{}

func (rotationLocker) LockRotation(context.Context, uuid.UUID) (func(context.Context) error, error) {
	return func(context.Context) error { return nil }, nil
}

type rotatingCredentials struct {
	failure                    error
	issued, revoked, committed int
}

func (r *rotatingCredentials) IssueInitial(context.Context, models.Credentials, int) (*registry.InitialRotation, error) {
	if r.failure != nil {
		return nil, r.failure
	}
	return &registry.InitialRotation{
		Config: json.RawMessage("{}"), Generated: [models.GeneratedCredentialSlots]json.RawMessage{json.RawMessage("{}")},
		Credentials: models.Credentials{"secret": "rotated-first"},
		AfterCommit: func(context.Context) error { r.committed++; return nil },
	}, nil
}

func (r *rotatingCredentials) Issue(context.Context, json.RawMessage, models.Credentials, int, int) (json.RawMessage, models.Credentials, error) {
	r.issued++
	if r.failure != nil {
		return nil, nil, r.failure
	}
	return json.RawMessage("{}"), models.Credentials{"secret": "rotated-again"}, nil
}

func (r *rotatingCredentials) Revoke(context.Context, json.RawMessage, json.RawMessage, models.Credentials) error {
	r.revoked++
	return nil
}

func withRotation(f *fixture) (*appconnectiontest.FakeRotationStore, *queuetest.Fake, *rotatingCredentials) {
	store, jobs, provider := appconnectiontest.NewFakeRotationStore(f.store), queuetest.New(), &rotatingCredentials{}
	stores := service.Stores{Connections: f.store, Usage: f.usage, Rotations: store}
	f.svc = service.New(f.t.Context(), discardLogger(), &service.Deps{
		Store: f.store, Rotations: store, Permission: f.perms, Cipher: reverseCipher{}, Plan: f.plan,
		Tx: pgtx.NewInMemoryRunner(stores, func() func() {
			restoreConnections, restoreRotations := f.store.Snapshot(), store.Snapshot()
			return func() { restoreConnections(); restoreRotations() }
		}),
		Rotation: service.RotationDeps{
			Queue: jobs, Locker: rotationLocker{},
			Providers: map[models.RotationStrategy]registry.RotationProviderFactory{
				models.RotationStrategyAzureClientSecret: func(*models.AppConnection) registry.RotationProvider { return provider },
			},
		},
		Providers: &registry.Deps{Env: func(context.Context) (registry.Env, error) { return registry.Env{}, nil }},
	})
	return store, jobs, provider
}

func TestRotateCredentials_QueuesAndPersistsWorkerOutcome(t *testing.T) {
	f := newFixture(t)
	rotations, jobs, provider := withRotation(f)
	ctx := t.Context()
	created := f.create(t, service.CreateInput{Name: "rotating", App: rotatingProvider, Method: "client-secret",
		IsAutoRotationEnabled: true, Rotation: rotationScheduleChange(30)})
	require.Equal(t, 1, provider.committed)
	get := func() *models.CredentialRotation {
		t.Helper()
		found, err := rotations.FindByConnection(ctx, created.ID, pgtx.Primary)
		require.NoError(t, err)
		require.NotNil(t, found)
		return found
	}
	initial := get().Record()

	f.perms.org.denied = map[service.Action]bool{service.ActionRotateCredentials: true}
	_, err := f.svc.RotateCredentials(ctx, f.actor, rotatingProvider, created.ID, "")
	assertError(t, err, http.StatusForbidden, "rotate")
	require.Empty(t, jobs.Jobs())
	require.Equal(t, initial, get().Record())
	delete(f.perms.org.denied, service.ActionRotateCredentials)

	// Force the queued timestamp past the initial issuance's millisecond.
	require.Eventually(t, func() bool { return time.Now().Truncate(time.Millisecond).After(*initial.LastRotatedAt) }, time.Second, time.Millisecond)
	result, err := f.svc.RotateCredentials(ctx, f.actor, rotatingProvider, created.ID, "")
	require.NoError(t, err)
	require.Equal(t, "rotated-first", result.Credentials["secret"])
	require.Equal(t, initial, get().Record())
	pending := jobs.Jobs()
	require.Len(t, pending, 1)
	require.Equal(t, queue.JobAppConnectionCredentialRotationRotate, pending[0].Name)
	job := &queue.Job{Payload: pending[0].Payload, ID: "manual-job", MaxAttempts: 1}
	require.NoError(t, f.svc.HandleRotationJob(ctx, job))
	require.NoError(t, f.svc.HandleRotationJob(ctx, job))
	require.Equal(t, 1, provider.issued)
	require.Equal(t, 1, get().Record().ActiveIndex)
	result, err = f.svc.FindByID(ctx, f.actor, rotatingProvider, created.ID, "")
	require.NoError(t, err)
	require.Equal(t, "rotated-again", result.Credentials["secret"])

	payload, err := json.Marshal(map[string]any{"rotationId": initial.ID, "queuedAt": time.Now().Add(time.Second)})
	require.NoError(t, err)
	before, err := f.store.FindByID(ctx, created.ID, pgtx.Primary)
	require.NoError(t, err)
	provider.failure = errors.New("rotation failed")
	require.ErrorIs(t, f.svc.HandleRotationJob(ctx, &queue.Job{Payload: payload, ID: "failed-job", MaxAttempts: 1}), provider.failure)
	after, err := f.store.FindByID(ctx, created.ID, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, before.Record(), after.Record())
	require.Equal(t, models.RotationStatusFailed, get().Record().Status)
	require.Equal(t, queue.JobAppConnectionCredentialRotationSendNotification, jobs.Jobs()[1].Name)
}

func TestUpdateRotation_RefusesIncompleteScheduleAndPausesResumes(t *testing.T) {
	f := newFixture(t)
	rotations, _, _ := withRotation(f)
	ctx := t.Context()
	created := f.create(t, service.CreateInput{Name: "rotating", App: rotatingProvider, Method: "client-secret"})
	on, off, days := true, false, 60
	_, err := f.svc.Update(ctx, f.actor, rotatingProvider, &service.UpdateInput{
		ConnectionID: created.ID, IsAutoRotationEnabled: &on, Rotation: &models.RotationScheduleChange{Interval: &days},
	}, "")
	assertError(t, err, http.StatusBadRequest, "Rotation interval and schedule are required")
	current, err := f.store.FindByID(ctx, created.ID, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, created.Record, current.Record())
	existing, err := rotations.FindByConnection(ctx, created.ID, pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, existing)
	for _, enabled := range []*bool{&on, &off, &on} {
		_, err := f.svc.Update(ctx, f.actor, rotatingProvider, &service.UpdateInput{
			ConnectionID: created.ID, IsAutoRotationEnabled: enabled, Rotation: rotationScheduleChange(days),
		}, "")
		require.NoError(t, err)
		current, err := f.store.FindByID(ctx, created.ID, pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, *enabled, current.IsAutoRotationEnabled())
		state, err := rotations.FindByConnection(ctx, created.ID, pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, *enabled, state.Record().NextRotationAt != nil)
	}
}
