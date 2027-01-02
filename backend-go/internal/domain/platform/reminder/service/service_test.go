package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/reminder/models"
	"github.com/infisical/api/internal/domain/platform/reminder/service"
	"github.com/infisical/api/internal/domain/platform/reminder/store"
	remindertest "github.com/infisical/api/internal/domain/platform/reminder/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fixture struct {
	secret       *service.Secret
	st           *remindertest.FakeStore
	calls        []string
	fail, denied bool
	allowed      []string
	alert        service.AlertInput
	events       []service.Event
}

func (f *fixture) FindSecret(_ context.Context, id string, _ pgtx.ReadFrom) (*service.Secret, error) {
	f.calls = append(f.calls, "lookup")
	if f.secret.ID != id {
		return nil, nil
	}
	return f.secret, nil
}
func (f *fixture) AssertSecret(_ context.Context, _ *auth.Identity, _ *service.Secret, edit bool) error {
	if edit {
		f.calls = append(f.calls, "edit")
	} else {
		f.calls = append(f.calls, "describe")
	}
	if f.denied {
		return errors.New("permission denied")
	}
	return nil
}
func (f *fixture) Prepare(_ context.Context, _ *auth.Identity, in service.AlertInput) (service.PreparedAlert, error) {
	f.calls = append(f.calls, "prepare")
	f.alert = in
	return f, nil
}
func (f *fixture) Apply(_ context.Context, _ *pgtx.Tx) error {
	f.calls = append(f.calls, "apply")
	if f.fail {
		return errors.New("alert refused")
	}
	return nil
}
func (f *fixture) Recipients(_ context.Context, ids []string) (map[string][]string, error) {
	out := map[string][]string{}
	for _, id := range ids {
		out[id] = f.allowed
	}
	return out, nil
}
func (f *fixture) Delete(_ context.Context, _ *pgtx.Tx, _ []string) error {
	if f.fail {
		return errors.New("delete refused")
	}
	return nil
}
func (f *fixture) Transfer(context.Context, *pgtx.Tx, service.Move, bool) error { return nil }
func (f *fixture) ResourceIDs(context.Context, string, int) ([]string, error)   { return nil, nil }
func (f *fixture) FilterUsers(context.Context, string, string, []string) ([]string, error) {
	return f.allowed, nil
}
func (f *fixture) InvalidateProject(context.Context, string) error {
	f.calls = append(f.calls, "invalidate")
	return nil
}
func (f *fixture) EmitDue(_ context.Context, _ *pgtx.Tx, event service.Event) error {
	if f.fail {
		return errors.New("outbox refused")
	}
	f.events = append(f.events, event)
	return nil
}

func setup(t *testing.T) (*fixture, *service.Service, *auth.Identity, time.Time) {
	t.Helper()
	actor := &auth.Identity{OrgID: uuid.New()}
	st := remindertest.NewFakeStore()
	secret := &service.Secret{ID: uuid.NewString(), OrgID: actor.OrgID.String(), ProjectID: uuid.NewString(), Path: "/apps", Type: "shared", Active: true}
	st.AddSecret(secret.ID, remindertest.Scope{OrgID: secret.OrgID, ProjectID: secret.ProjectID})
	f := &fixture{secret: secret, st: st}
	now := time.Date(2026, 10, 7, 0, 0, 0, 0, time.UTC)
	s := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: st, Tx: pgtx.NewInMemoryRunner[store.Store](st, st.Snapshot), Secrets: f, Permission: f, Alerts: f, Resources: f, Events: f, Cache: f, Now: func() time.Time { return now },
	})
	return f, s, actor, now
}

func TestReminderWritesAndRejections(t *testing.T) {
	f, s, actor, now := setup(t)
	ctx := t.Context()
	id := f.secret.ID
	in := service.Input{Schedule: models.ScheduleInput{NextDate: &now}}
	empty, err := s.Get(ctx, actor, id)
	require.NoError(t, err)
	require.Nil(t, empty)
	f.calls = nil
	f.denied = true
	require.ErrorContains(t, s.Create(ctx, actor, id, in), "permission denied")
	require.Equal(t, []string{"lookup", "edit"}, f.calls)
	f.denied = false
	in.Recipients = []string{"old-member"}
	require.ErrorContains(t, s.Create(ctx, actor, id, in), "None of the selected")
	got, err := f.st.Find(ctx, id)
	require.NoError(t, err)
	require.Nil(t, got)
	in.Recipients = nil
	f.fail = true
	require.ErrorContains(t, s.Create(ctx, actor, id, in), "alert refused")
	got, err = f.st.Find(ctx, id)
	require.NoError(t, err)
	require.Nil(t, got)
	f.fail = false
	f.calls = nil
	require.NoError(t, s.Create(ctx, actor, id, in))
	require.True(t, f.alert.ProjectMembers)
	require.Equal(t, []string{"lookup", "edit", "prepare", "apply", "invalidate"}, f.calls)
	f.allowed = []string{"user-1"}
	result, err := s.Get(ctx, actor, id)
	require.NoError(t, err)
	require.Equal(t, f.allowed, result.Recipients)
	f.fail = true
	require.ErrorContains(t, s.Delete(ctx, actor, id), "delete refused")
	got, err = f.st.Find(ctx, id)
	require.NoError(t, err)
	require.NotNil(t, got)
	f.fail = false
	require.NoError(t, s.Delete(ctx, actor, id))
	got, err = f.st.Find(ctx, id)
	require.NoError(t, err)
	require.Nil(t, got)
}

func TestDispatchRollsBackThenAdvancesAndDeletes(t *testing.T) {
	f, s, actor, now := setup(t)
	ctx := t.Context()
	id := f.secret.ID
	due := now.AddDate(0, 0, -2)
	require.NoError(t, s.Create(ctx, actor, id, service.Input{Schedule: models.ScheduleInput{RepeatDays: new(2), FromDate: &due}}))
	f.fail = true
	require.NoError(t, s.Dispatch(ctx, now))
	got, err := f.st.Find(ctx, id)
	require.NoError(t, err)
	require.True(t, got.IsOccurrence(due))
	require.Empty(t, f.events)
	f.fail = false
	require.NoError(t, s.Dispatch(ctx, now))
	require.Len(t, f.events, 1)
	require.Equal(t, "2026-10-05", f.events[0].OccurrenceDate)
	got, err = f.st.Find(ctx, id)
	require.NoError(t, err)
	require.True(t, got.IsOccurrence(now.AddDate(0, 0, 2)))
	require.NoError(t, s.Create(ctx, actor, id, service.Input{Schedule: models.ScheduleInput{NextDate: &now}, ExplicitRepeat: true}))
	require.NoError(t, s.Dispatch(ctx, now))
	require.Len(t, f.events, 2)
	got, err = f.st.Find(ctx, id)
	require.NoError(t, err)
	require.Nil(t, got)
}

func TestProviderScopesAndFormatsTargets(t *testing.T) {
	f, _, actor, _ := setup(t)
	ctx := t.Context()
	f.secret.Key = "API_KEY"
	f.secret.Environment = "prod"
	f.secret.EnvironmentName = "Production"
	p := service.NewAlertProvider(f, f, "https://infisical.example")
	data := json.RawMessage(`{"occurrenceDate":"2026-10-05","note":"Rotate","repeatDays":2}`)
	ids := []string{f.secret.ID, "missing"}
	targets, err := p.FindTargets(ctx, models.DueEvent, f.secret.OrgID, f.secret.ProjectID, ids, data)
	require.NoError(t, err)
	require.Len(t, targets, 1)
	payload := p.BuildPayload(targets)
	require.Equal(t, "Every 2 days", payload.Condition)
	require.Equal(t, "October 5, 2026", payload.Items[0].Fields[3].Value)
	require.Equal(t, "Rotate", payload.Items[0].Fields[4].Value)
	require.Equal(t, f.secret.ID+":2026-10-05", targets[0].ID())
	_, err = p.FindTargets(ctx, models.DueEvent, f.secret.OrgID, f.secret.ProjectID, ids, json.RawMessage(`{}`))
	require.Error(t, err)
	targets, err = p.FindTargets(ctx, models.DueEvent, f.secret.OrgID, "wrong", ids, data)
	require.NoError(t, err)
	require.Empty(t, targets)
	names, err := p.ResourceNames(ctx, "wrong", ids)
	require.NoError(t, err)
	require.Empty(t, names)
	link, err := p.ViewURL(ctx, f.secret.OrgID, f.secret.ProjectID, f.secret.ID)
	require.NoError(t, err)
	require.Contains(t, link, "secretPath=%2Fapps&environments=%5B%22prod%22%5D&search=API_KEY")
	require.NoError(t, p.AssertPermission(ctx, actor, f.secret.OrgID, f.secret.ProjectID, f.secret.ID, true))
	require.Error(t, p.AssertResourceInScope(ctx, f.secret.OrgID, "", f.secret.ID))
	require.Error(t, p.AssertResourceInScope(ctx, f.secret.OrgID, f.secret.ProjectID, ""))
	f.secret.Type = "personal"
	require.ErrorContains(t, p.AssertResourceInScope(ctx, f.secret.OrgID, f.secret.ProjectID, f.secret.ID), "shared secrets")
}
