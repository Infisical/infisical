package service_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/clients"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/service"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	auditlogstreamtest "github.com/infisical/api/internal/domain/platform/auditlogstream/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Ported from services/audit-log-streams/service.test.ts.

// fakeProvider accepts any credentials unless refusal is set, and records what it validated.
type fakeProvider struct {
	provider   models.Provider
	refusal    error
	validated  []string
	onValidate func()
}

func (p *fakeProvider) Option() clients.Option {
	return clients.Option{Name: p.provider.Name(), Provider: p.provider}
}

func (p *fakeProvider) ValidateCredentials(_ context.Context, credentials json.RawMessage) (json.RawMessage, error) {
	if p.onValidate != nil {
		p.onValidate()
	}
	if p.refusal != nil {
		return nil, p.refusal
	}
	p.validated = append(p.validated, string(credentials))
	return credentials, nil
}

func (*fakeProvider) DestinationHost(credentials json.RawMessage) string {
	var parsed struct {
		URL string `json:"url"`
	}
	_ = json.Unmarshal(credentials, &parsed)
	return models.HostOf(parsed.URL)
}

// maskingProvider restores a masked token from the stored credentials.
type maskingProvider struct{ fakeProvider }

func (*maskingProvider) RestoreMaskedValues(credentials json.RawMessage, readStored func() (json.RawMessage, error)) (json.RawMessage, error) {
	var sent, stored map[string]any
	if err := json.Unmarshal(credentials, &sent); err != nil {
		return nil, err
	}
	if sent["token"] != models.MaskedCredentialValue {
		return credentials, nil
	}
	raw, err := readStored()
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(raw, &stored); err != nil {
		return nil, err
	}
	sent["token"] = stored["token"]
	return json.Marshal(sent)
}

// fakeCipher "seals" by prefixing the organization, so a test can read what was stored.
type fakeCipher struct{}

func (fakeCipher) Encrypt(_ context.Context, orgID uuid.UUID, credentials json.RawMessage) ([]byte, error) {
	return append([]byte(orgID.String()+"|"), credentials...), nil
}

func (fakeCipher) Decrypt(_ context.Context, orgID uuid.UUID, encrypted []byte) (json.RawMessage, error) {
	return json.RawMessage(encrypted[len(orgID.String())+1:]), nil
}

type fakePlan struct{ plan service.Plan }

func (p *fakePlan) StreamPlan(context.Context, uuid.UUID) (*service.Plan, error) { return &p.plan, nil }

// fakeAccess grants the listed actions and records what was asked.
type fakeAccess struct {
	allowed []service.Action
	asked   []service.Action
}

func (a *fakeAccess) AssertStreams(_ context.Context, _ *auth.Identity, action service.Action) error {
	a.asked = append(a.asked, action)
	for _, allowed := range a.allowed {
		if allowed == action {
			return nil
		}
	}
	return errutil.Forbidden("You are not allowed to %s on audit-log-streams", action).WithName("PermissionDenied")
}

type fakeActivityPolicy struct {
	refuse bool
	asked  int
}

func (p *fakeActivityPolicy) AssertCanConfigure(context.Context, *auth.Identity) error {
	p.asked++
	if p.refuse {
		return errutil.Forbidden("Only PAM admins can route session activity to a log stream")
	}
	return nil
}

type fixture struct {
	svc      *service.Service
	store    *auditlogstreamtest.FakeStore
	custom   *fakeProvider
	sumo     *maskingProvider
	plan     *fakePlan
	access   *fakeAccess
	activity *fakeActivityPolicy
	actor    *auth.Identity
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{
		store:    auditlogstreamtest.NewFakeStore(),
		custom:   &fakeProvider{provider: models.ProviderCustom},
		sumo:     &maskingProvider{fakeProvider{provider: models.ProviderSumoLogic}},
		plan:     &fakePlan{plan: service.Plan{IncludesStreams: true}},
		access:   &fakeAccess{allowed: []service.Action{service.ActionRead, service.ActionEdit}},
		activity: &fakeActivityPolicy{},
		actor:    &auth.Identity{Actor: auth.ActorTypeUser, OrgID: uuid.New()},
	}
	f.svc = service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{
		Tx:    pgtx.NewInMemoryRunner[store.Store](f.store, f.store.Snapshot),
		Store: f.store,
		Providers: map[models.Provider]service.Provider{
			models.ProviderCustom: f.custom, models.ProviderSumoLogic: f.sumo,
			models.ProviderDatadog: &fakeProvider{provider: models.ProviderDatadog},
		},
		Cipher: fakeCipher{}, Plan: f.plan, Access: f.access, Activity: f.activity,
	})
	return f
}

const customCredentials = `{"url":"https://logs.example.com/hook","headers":[]}`

var sessionActivity = mustFilters(`{"pamSessionActivity":{"includeOutput":false}}`)

func mustFilters(raw string) models.Filters {
	filters, err := models.RestoreFilters(json.RawMessage(raw))
	if err != nil {
		panic(err)
	}
	return filters
}

// seed stores a stream directly, as an earlier request would have left it.
func (f *fixture) seed(t *testing.T, provider models.Provider, mode models.Mode, credentials, filters string) *models.Stream {
	t.Helper()
	sealed, err := fakeCipher{}.Encrypt(context.Background(), f.actor.OrgID, json.RawMessage(credentials))
	require.NoError(t, err)
	record := &models.Record{
		ID: uuid.New(), OrgID: f.actor.OrgID, Provider: string(provider), EncryptedCredentials: sealed, Mode: string(mode),
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}
	if filters != "" {
		record.Filters = json.RawMessage(filters)
	}
	stream, err := models.RestoreStream(record)
	require.NoError(t, err)
	_, err = f.store.Insert(context.Background(), stream)
	require.NoError(t, err)
	return stream
}

func (f *fixture) stored(t *testing.T, id uuid.UUID) *models.Stream {
	t.Helper()
	stream, err := f.store.FindByID(context.Background(), id, pgtx.Primary)
	require.NoError(t, err)
	return stream
}

func requireRefusal(t *testing.T, err error, status int, message string) {
	t.Helper()
	var refusal *errutil.Error
	require.ErrorAs(t, err, &refusal)
	require.Equal(t, status, refusal.Status)
	require.Equal(t, message, refusal.Message)
}

func TestCreate_StoresTheValidatedCredentialsEncryptedAndAnswersTheDestinationHost(t *testing.T) {
	f := newFixture(t)
	changed, err := f.svc.Create(context.Background(), f.actor, &service.CreateInput{Provider: models.ProviderCustom, Credentials: json.RawMessage(customCredentials)})
	require.NoError(t, err)
	require.Equal(t, "logs.example.com", changed.DestinationHost)
	require.JSONEq(t, customCredentials, string(changed.Credentials))
	require.Equal(t, models.ModeBatch, changed.Stream.Mode())

	stored := f.stored(t, changed.Stream.ID())
	require.Equal(t, f.actor.OrgID.String()+"|"+customCredentials, string(stored.EncryptedCredentials()))
	require.Equal(t, []service.Action{service.ActionEdit}, f.access.asked)
	require.Zero(t, f.activity.asked, "a stream without session activity is left to the org permission alone")
}

func TestCreate_RefusesWhenThePlanDoesNotIncludeLogStreams(t *testing.T) {
	f := newFixture(t)
	f.plan.plan.IncludesStreams = false
	_, err := f.svc.Create(context.Background(), f.actor, &service.CreateInput{Provider: models.ProviderCustom, Credentials: json.RawMessage(customCredentials)})
	requireRefusal(t, err, http.StatusBadRequest, "Failed to create Audit Log Stream: Plan restriction. Upgrade plan to continue.")
	require.Empty(t, f.access.asked, "the plan is checked before the permission")
	require.Zero(t, f.store.Count())
}

func TestCreate_RefusesAStreamPastThePlansLimit(t *testing.T) {
	f := newFixture(t)
	f.plan.plan.Limit = 1
	f.seed(t, models.ProviderCustom, models.ModeBatch, customCredentials, "")
	_, err := f.svc.Create(context.Background(), f.actor, &service.CreateInput{Provider: models.ProviderCustom, Credentials: json.RawMessage(customCredentials)})
	requireRefusal(t, err, http.StatusBadRequest, "Failed to create Audit Log Stream: Plan limit reached. Contact Infisical to increase quota.")
	require.Empty(t, f.custom.validated, "the destination is not contacted")
	require.Equal(t, 1, f.store.Count())
}

func TestCreate_StoresNothingWhenTheDestinationRefusesTheCredentials(t *testing.T) {
	f := newFixture(t)
	f.custom.refusal = errutil.BadRequest("Failed to connect with upstream source: Request failed with status code 401")
	_, err := f.svc.Create(context.Background(), f.actor, &service.CreateInput{Provider: models.ProviderCustom, Credentials: json.RawMessage(customCredentials)})
	requireRefusal(t, err, http.StatusBadRequest, "Failed to connect with upstream source: Request failed with status code 401")
	require.Zero(t, f.store.Count())
}

func TestCreate_RefusesARoleWithOnlyRead(t *testing.T) {
	f := newFixture(t)
	f.access.allowed = []service.Action{service.ActionRead}
	_, err := f.svc.Create(context.Background(), f.actor, &service.CreateInput{Provider: models.ProviderCustom, Credentials: json.RawMessage(customCredentials)})
	requireRefusal(t, err, http.StatusForbidden, "You are not allowed to edit on audit-log-streams")
	require.Empty(t, f.custom.validated)
	require.Zero(t, f.store.Count())
}

func TestCreate_SessionActivityNeedsThePolicy(t *testing.T) {
	f := newFixture(t)
	in := &service.CreateInput{Provider: models.ProviderCustom, Credentials: json.RawMessage(customCredentials), Filters: sessionActivity}

	f.activity.refuse = true
	_, err := f.svc.Create(context.Background(), f.actor, in)
	requireRefusal(t, err, http.StatusForbidden, "Only PAM admins can route session activity to a log stream")
	require.Empty(t, f.custom.validated)
	require.Zero(t, f.store.Count())

	f.activity.refuse = false
	changed, err := f.svc.Create(context.Background(), f.actor, in)
	require.NoError(t, err)
	require.True(t, f.stored(t, changed.Stream.ID()).Filters().ReceivesSessionActivity())
}

func TestUpdate_ReplacesTheCredentialsAndStartsHealthOver(t *testing.T) {
	f := newFixture(t)
	stream := f.seed(t, models.ProviderCustom, models.ModeBatch, customCredentials, `{"products":["pam"]}`)
	_, err := f.store.MarkFailing(context.Background(), stream.ID(), "down")
	require.NoError(t, err)

	next := `{"url":"https://new.example.com","headers":[]}`
	changed, err := f.svc.Update(context.Background(), f.actor, &service.UpdateInput{ID: stream.ID(), Provider: models.ProviderCustom, Credentials: json.RawMessage(next)})
	require.NoError(t, err)
	require.Equal(t, "new.example.com", changed.DestinationHost)

	stored := f.stored(t, stream.ID())
	require.Equal(t, f.actor.OrgID.String()+"|"+next, string(stored.EncryptedCredentials()))
	require.Nil(t, stored.FailingSince())
	require.Nil(t, stored.LastDeliveryError())
	require.Equal(t, []models.Product{models.ProductPAM}, stored.Filters().Products(), "filters not sent are kept")
	require.Equal(t, []service.Action{service.ActionEdit}, f.access.asked)
	require.Zero(t, f.activity.asked)
}

func TestUpdate_PutsBackAMaskedValueFromTheStoredCredentials(t *testing.T) {
	f := newFixture(t)
	stream := f.seed(t, models.ProviderSumoLogic, models.ModeBatch, `{"url":"https://old.example.com","token":"stored-token"}`, "")
	_, err := f.svc.Update(context.Background(), f.actor, &service.UpdateInput{
		ID: stream.ID(), Provider: models.ProviderSumoLogic, Credentials: json.RawMessage(`{"url":"https://new.example.com","token":"******"}`),
	})
	require.NoError(t, err)
	require.JSONEq(t, `{"url":"https://new.example.com","token":"stored-token"}`, f.sumo.validated[0])
}

func TestUpdate_RefusesWhenThePlanDoesNotIncludeLogStreams(t *testing.T) {
	f := newFixture(t)
	stream := f.seed(t, models.ProviderCustom, models.ModeBatch, customCredentials, "")
	f.plan.plan.IncludesStreams = false
	_, err := f.svc.Update(context.Background(), f.actor, &service.UpdateInput{ID: stream.ID(), Provider: models.ProviderCustom, Credentials: json.RawMessage(`{"url":"https://new","headers":[]}`)})
	requireRefusal(t, err, http.StatusBadRequest, "Failed to update Audit Log Stream: Plan restriction. Upgrade plan to continue.")
	require.Equal(t, stream.EncryptedCredentials(), f.stored(t, stream.ID()).EncryptedCredentials())
}

func TestUpdate_RefusesAStreamThatDoesNotExist(t *testing.T) {
	f := newFixture(t)
	missing := uuid.New()
	_, err := f.svc.Update(context.Background(), f.actor, &service.UpdateInput{ID: missing, Provider: models.ProviderCustom, Credentials: json.RawMessage(customCredentials)})
	requireRefusal(t, err, http.StatusNotFound, "Audit Log Stream with ID '"+missing.String()+"' not found")
	require.Empty(t, f.access.asked)
}

func TestUpdate_RefusesAnotherProvidersStreamAndLeavesItUnchanged(t *testing.T) {
	f := newFixture(t)
	stream := f.seed(t, models.ProviderCustom, models.ModeBatch, customCredentials, "")
	_, err := f.svc.Update(context.Background(), f.actor, &service.UpdateInput{ID: stream.ID(), Provider: models.ProviderDatadog, Credentials: json.RawMessage(`{"url":"https://dd"}`)})
	requireRefusal(t, err, http.StatusBadRequest, "Audit Log Stream with ID '"+stream.ID().String()+"' is not for provider 'datadog'")
	require.Equal(t, stream.EncryptedCredentials(), f.stored(t, stream.ID()).EncryptedCredentials())
}

func TestUpdate_UpgradesSingleDeliveryToBatchAndRefusesTheReverse(t *testing.T) {
	f := newFixture(t)
	stream := f.seed(t, models.ProviderCustom, models.ModeSingle, customCredentials, "")
	in := &service.UpdateInput{ID: stream.ID(), Provider: models.ProviderCustom, Credentials: json.RawMessage(customCredentials)}

	_, err := f.svc.Update(context.Background(), f.actor, in)
	require.NoError(t, err)
	require.Equal(t, models.ModeSingle, f.stored(t, stream.ID()).Mode(), "no mode sent keeps single delivery")

	in.Mode = models.ModeBatch
	_, err = f.svc.Update(context.Background(), f.actor, in)
	require.NoError(t, err)
	require.Equal(t, models.ModeBatch, f.stored(t, stream.ID()).Mode())

	in.Mode = models.ModeSingle
	validatedBefore := len(f.custom.validated)
	_, err = f.svc.Update(context.Background(), f.actor, in)
	requireRefusal(t, err, http.StatusBadRequest, "Audit Log Stream cannot be switched from batch delivery back to single delivery")
	require.Len(t, f.custom.validated, validatedBefore)
	require.Equal(t, models.ModeBatch, f.stored(t, stream.ID()).Mode())
}

func TestUpdate_RefusesAnyEditOfASessionActivityStreamByAnActorThePolicyRefuses(t *testing.T) {
	f := newFixture(t)
	stream := f.seed(t, models.ProviderCustom, models.ModeBatch, customCredentials, `{"pamSessionActivity":{"includeOutput":true}}`)
	f.activity.refuse = true
	_, err := f.svc.Update(context.Background(), f.actor, &service.UpdateInput{ID: stream.ID(), Provider: models.ProviderCustom, Credentials: json.RawMessage(`{"url":"https://new","headers":[]}`)})
	requireRefusal(t, err, http.StatusForbidden, "Only PAM admins can route session activity to a log stream")
	require.Equal(t, stream.EncryptedCredentials(), f.stored(t, stream.ID()).EncryptedCredentials())
}

func TestUpdate_RefusesIfSessionActivityWasTurnedOnWhileCredentialsWereTested(t *testing.T) {
	f := newFixture(t)
	stream := f.seed(t, models.ProviderCustom, models.ModeBatch, customCredentials, "")
	var concurrent *models.Stream
	f.custom.onValidate = func() {
		var err error
		concurrent, err = f.store.Update(context.Background(), stream.Reconfigure(&models.Change{EncryptedCredentials: stream.EncryptedCredentials(), Filters: &sessionActivity}))
		require.NoError(t, err)
	}
	_, err := f.svc.Update(context.Background(), f.actor, &service.UpdateInput{ID: stream.ID(), Provider: models.ProviderCustom, Credentials: json.RawMessage(`{"url":"https://new","headers":[]}`)})
	requireRefusal(t, err, http.StatusConflict, "PAM session activity was turned on for this log stream while you were updating it. Reload the stream and try again.")
	require.Equal(t, concurrent.EncryptedCredentials(), f.stored(t, stream.ID()).EncryptedCredentials())
	require.True(t, f.stored(t, stream.ID()).Filters().ReceivesSessionActivity())
}

func TestUpdate_RefusesIfTheStreamWasDeletedWhileCredentialsWereTested(t *testing.T) {
	f := newFixture(t)
	stream := f.seed(t, models.ProviderCustom, models.ModeBatch, customCredentials, "")
	f.custom.onValidate = func() {
		_, err := f.store.DeleteByID(context.Background(), stream.ID())
		require.NoError(t, err)
	}
	_, err := f.svc.Update(context.Background(), f.actor, &service.UpdateInput{ID: stream.ID(), Provider: models.ProviderCustom, Credentials: json.RawMessage(customCredentials)})
	requireRefusal(t, err, http.StatusNotFound, "Audit Log Stream with ID '"+stream.ID().String()+"' not found")
	require.Zero(t, f.store.Count())
}

func TestUpdate_RefusesAStreamOfAnotherOrganization(t *testing.T) {
	f := newFixture(t)
	stream := f.seed(t, models.ProviderCustom, models.ModeBatch, customCredentials, "")
	outsider := &auth.Identity{Actor: auth.ActorTypeUser, OrgID: uuid.New()}
	_, err := f.svc.Update(context.Background(), outsider, &service.UpdateInput{ID: stream.ID(), Provider: models.ProviderCustom, Credentials: json.RawMessage(`{"url":"https://new","headers":[]}`)})
	requireRefusal(t, err, http.StatusForbidden,
		"Your token is scoped to organization with ID "+outsider.OrgID.String()+", but this resource belongs to a different organization.")
	require.Equal(t, stream.EncryptedCredentials(), f.stored(t, stream.ID()).EncryptedCredentials())
}

func TestDelete_DeletesTheStreamAndAnswersItsDecryptedCredentials(t *testing.T) {
	f := newFixture(t)
	stream := f.seed(t, models.ProviderCustom, models.ModeBatch, customCredentials, `{"pamSessionActivity":{"includeOutput":true}}`)
	f.activity.refuse = true
	f.plan.plan.IncludesStreams = false

	changed, err := f.svc.Delete(context.Background(), f.actor, stream.ID(), models.ProviderCustom)
	require.NoError(t, err)
	require.JSONEq(t, customCredentials, string(changed.Credentials))
	require.Equal(t, "logs.example.com", changed.DestinationHost)
	require.Zero(t, f.store.Count())
	require.Zero(t, f.activity.asked, "deleting never asks the session activity policy")
}

func TestDelete_Refusals(t *testing.T) {
	f := newFixture(t)
	missing := uuid.New()
	_, err := f.svc.Delete(context.Background(), f.actor, missing, models.ProviderCustom)
	requireRefusal(t, err, http.StatusNotFound, "Audit Log Stream with ID '"+missing.String()+"' not found")

	stream := f.seed(t, models.ProviderCustom, models.ModeBatch, customCredentials, "")
	_, err = f.svc.Delete(context.Background(), f.actor, stream.ID(), models.ProviderSplunk)
	requireRefusal(t, err, http.StatusBadRequest, "Audit Log Stream with ID '"+stream.ID().String()+"' is not for provider 'splunk'")
	require.Equal(t, 1, f.store.Count())

	f.access.allowed = []service.Action{service.ActionRead}
	_, err = f.svc.Delete(context.Background(), f.actor, stream.ID(), models.ProviderCustom)
	requireRefusal(t, err, http.StatusForbidden, "You are not allowed to edit on audit-log-streams")
	require.Equal(t, 1, f.store.Count())
}

func TestGet_AnswersTheStreamWithItsDecryptedCredentials(t *testing.T) {
	f := newFixture(t)
	f.access.allowed = []service.Action{service.ActionRead}
	stream := f.seed(t, models.ProviderCustom, models.ModeBatch, customCredentials, "")

	view, err := f.svc.Get(context.Background(), f.actor, stream.ID(), models.ProviderCustom)
	require.NoError(t, err)
	require.Equal(t, stream.ID(), view.Stream.ID())
	require.JSONEq(t, customCredentials, string(view.Credentials))

	missing := uuid.New()
	_, err = f.svc.Get(context.Background(), f.actor, missing, models.ProviderCustom)
	requireRefusal(t, err, http.StatusNotFound, "Audit log stream with ID '"+missing.String()+"' not found")
}

func TestList_ListsTheOrgsStreamsForARoleWithRead(t *testing.T) {
	f := newFixture(t)
	f.access.allowed = []service.Action{service.ActionRead}
	first := f.seed(t, models.ProviderCustom, models.ModeBatch, customCredentials, "")
	other := newFixture(t)
	other.store = f.store
	other.seed(t, models.ProviderCustom, models.ModeBatch, customCredentials, "")

	views, err := f.svc.List(context.Background(), f.actor)
	require.NoError(t, err)
	require.Len(t, views, 1)
	require.Equal(t, first.ID(), views[0].Stream.ID())

	f.access.allowed = nil
	_, err = f.svc.List(context.Background(), f.actor)
	requireRefusal(t, err, http.StatusForbidden, "You are not allowed to read on audit-log-streams")
}

func TestProviderOptions_ListsEveryProviderByName(t *testing.T) {
	f := newFixture(t)
	require.Equal(t, []clients.Option{
		{Name: "Custom", Provider: models.ProviderCustom},
		{Name: "Datadog", Provider: models.ProviderDatadog},
		{Name: "Sumo Logic", Provider: models.ProviderSumoLogic},
	}, f.svc.ProviderOptions())
}
