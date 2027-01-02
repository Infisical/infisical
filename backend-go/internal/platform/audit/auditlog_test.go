package auditlog

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/auth"
)

func days(n int) *int { return &n }

func TestPolicyKeeps_RetentionAndEventClasses(t *testing.T) {
	require.True(t, Policy{}.KeepsLogs(), "nil retention keeps logs forever")
	require.False(t, Policy{RetentionDays: days(0)}.KeepsLogs())
	require.False(t, Policy{RetentionDays: days(0)}.Keeps(EventTypeGetSecret))

	off := &EventClassSwitches{}
	require.True(t, Policy{EventClasses: off}.Keeps(EventTypeGetSecret), "data access is always recorded")
	require.False(t, Policy{EventClasses: off}.Keeps(EventTypePermissionDenied))
	require.False(t, Policy{EventClasses: off}.Keeps(EventTypeLoginIdentityUniversalAuth))
	require.True(t, Policy{}.Keeps(EventTypePermissionDenied), "unloaded switches keep every class")
	require.True(t, Policy{EventClasses: &EventClassSwitches{Authorization: true}}.Keeps(EventTypePermissionDenied))
}

func TestPolicyExpiresAt_ProjectRetentionOnlyWithinPlan(t *testing.T) {
	created := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	require.Equal(t, MaxExpiresAt, Policy{}.ExpiresAt(created))
	require.Equal(t, created.AddDate(0, 0, 30), Policy{RetentionDays: days(30)}.ExpiresAt(created))
	require.Equal(t, created.AddDate(0, 0, 7), Policy{RetentionDays: days(30), ProjectRetentionDays: days(7)}.ExpiresAt(created))
	require.Equal(t, created.AddDate(0, 0, 30), Policy{RetentionDays: days(30), ProjectRetentionDays: days(90)}.ExpiresAt(created))
	require.Equal(t, created.AddDate(0, 0, 90), Policy{ProjectRetentionDays: days(90)}.ExpiresAt(created))
	require.Equal(t, MaxExpiresAt, Policy{RetentionDays: days(MaxProjectRetentionDays)}.ExpiresAt(created), "capped for ClickHouse")
}

func TestClassOf_UnknownTypeIsManagement(t *testing.T) {
	require.Equal(t, EventClassManagement, ClassOf("some-future-event"))
	require.Equal(t, EventClassAuthorization, ClassOf(EventTypePermissionDenied))
	require.Equal(t, EventClassDataAccess, ClassOf(EventTypeGetSecret))
}

func TestResolveEventClassFilter(t *testing.T) {
	require.Nil(t, ResolveEventClassFilter([]EventClass{EventClassAuthorization}, []EventType{EventTypeGetSecret}))
	filter := ResolveEventClassFilter([]EventClass{EventClassAuthorization}, nil)
	require.Equal(t, authorizationEventTypes, filter.EventTypes)
	filter = ResolveEventClassFilter([]EventClass{EventClassManagement}, nil)
	require.Empty(t, filter.EventTypes)
	require.Contains(t, filter.ExcludeEventTypes, EventTypePermissionDenied)
	require.NotContains(t, filter.ExcludeEventTypes, EventTypeCreateSecret)
}

func TestNewEntry_RequiresOrganizationAndHonorsPolicy(t *testing.T) {
	_, err := NewEntry(&NewEntryInput{Event: Event{Type: EventTypeGetSecret}})
	require.ErrorContains(t, err, "has no organization")

	entry, err := NewEntry(&NewEntryInput{OrgID: "org", Event: Event{Type: EventTypeGetSecret}, Policy: Policy{RetentionDays: days(0)}})
	require.NoError(t, err)
	require.Nil(t, entry)
}

func TestEntryMarshalJSON_FrozenBufferShape(t *testing.T) {
	created := time.Date(2026, 1, 2, 3, 4, 5, 678_000_000, time.UTC)
	entry, err := NewEntry(&NewEntryInput{
		ID: "id-1", OrgID: "org-1", Actor: PlatformActor(), CreatedAt: created, Policy: Policy{RetentionDays: days(1)},
		Event: Event{Type: EventTypeGetSecrets, Metadata: GetSecretsEventMetadata{Environment: "dev", SecretPath: "/", NumberOfSecrets: 2}},
	})
	require.NoError(t, err)
	encoded, err := json.Marshal(entry)
	require.NoError(t, err)
	require.JSONEq(t, `{"id":"id-1","orgId":"org-1","actor":{"type":"platform","metadata":{}},
		"event":{"type":"get-secrets","metadata":{"environment":"dev","secretPath":"/","numberOfSecrets":2}},
		"createdAt":"2026-01-02T03:04:05.678Z","expiresAt":"2026-01-03T03:04:05.678Z"}`, string(encoded))
}

func TestCollapseKeyOf_MatchesTypeScriptHash(t *testing.T) {
	key, err := collapseKeyOf(EventTypePermissionDenied, []any{"org-1", nil, "user-1", "read", "secrets", "/api/v1/x", "GET"})
	require.NoError(t, err)
	require.Equal(t, "WBU8m4W6B2mli2L6h3u0BqZ15MHcwCHCCXt_RFN78SQ", key)
}

func TestGetUserAgentType_OperatorPrefix(t *testing.T) {
	require.Equal(t, string(UserAgentTypeK8Operator), GetUserAgentType("k8-operator/1.2.3"))
}

type fakeSource struct {
	retention *int
	projects  map[string]*ProjectConfig
	settings  *RecordingSettings
}

func (f *fakeSource) PlanRetentionDays(context.Context, string) (*int, error) {
	return f.retention, nil
}
func (f *fakeSource) Project(_ context.Context, id string) (*ProjectConfig, error) {
	return f.projects[id], nil
}
func (f *fakeSource) RecordingSettings(context.Context, string, string) (*RecordingSettings, error) {
	return f.settings, nil
}

type fakeBuffer struct {
	entries []*Entry
	err     error
}

func (f *fakeBuffer) Append(_ context.Context, entry *Entry) error {
	if f.err != nil {
		return f.err
	}
	f.entries = append(f.entries, entry)
	return nil
}

func newTestService(source *fakeSource, buffer *fakeBuffer) *Service {
	return NewService(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{Buffer: buffer, Source: source})
}

func TestRecordOrFail_RefusesProjectOfAnotherOrganization(t *testing.T) {
	orgID := uuid.New()
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID}
	buffer := &fakeBuffer{}
	svc := newTestService(&fakeSource{projects: map[string]*ProjectConfig{
		"mine":   {OrgID: orgID.String(), Name: "Mine", RetentionDays: days(3)},
		"theirs": {OrgID: uuid.NewString(), Name: "Theirs"},
	}}, buffer)

	err := svc.RecordOrFail(t.Context(), actor, &RecordInput{Event: Event{Type: EventTypeGetSecret}, ProjectID: "theirs"})
	require.ErrorIs(t, err, errRecordingRefused)
	err = svc.RecordOrFail(t.Context(), actor, &RecordInput{Event: Event{Type: EventTypeGetSecret}, ProjectID: "missing"})
	require.ErrorIs(t, err, errRecordingRefused)
	require.Empty(t, buffer.entries)

	require.NoError(t, svc.RecordOrFail(t.Context(), actor, &RecordInput{Event: Event{Type: EventTypeGetSecret}, ProjectID: "mine"}))
	require.Len(t, buffer.entries, 1)
	require.Equal(t, "Mine", buffer.entries[0].projectName)
	require.WithinDuration(t, buffer.entries[0].createdAt.AddDate(0, 0, 3), buffer.entries[0].expiresAt, 0)
}

func TestRecord_SwallowsBufferFailure(t *testing.T) {
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
	buffer := &fakeBuffer{err: errors.New("redis down")}
	svc := newTestService(&fakeSource{}, buffer)
	svc.Record(t.Context(), actor, &RecordInput{Event: Event{Type: EventTypeGetSecret}})
	require.Error(t, svc.RecordOrFail(t.Context(), actor, &RecordInput{Event: Event{Type: EventTypeGetSecret}}))
}

func TestRecordOrFail_DropsSwitchedOffClass(t *testing.T) {
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
	buffer := &fakeBuffer{}
	svc := newTestService(&fakeSource{settings: &RecordingSettings{}}, buffer)
	require.NoError(t, svc.RecordOrFail(t.Context(), actor, &RecordInput{Event: Event{Type: EventTypeLoginIdentityUniversalAuth}}))
	require.Empty(t, buffer.entries)
}

func TestCreateAuditLog_RequiresOrgOrProject(t *testing.T) {
	buffer := &fakeBuffer{}
	orgID := uuid.New()
	svc := newTestService(&fakeSource{projects: map[string]*ProjectConfig{"p": {OrgID: orgID.String(), Name: "P"}}}, buffer)

	err := svc.CreateAuditLog(t.Context(), &CreateAuditLogDTO{Event: Event{Type: EventTypeGetSecret}, Actor: PlatformActor()})
	require.ErrorContains(t, err, "Must specify either project id or org id")
	require.NoError(t, svc.CreateAuditLog(t.Context(), &CreateAuditLogDTO{Event: Event{Type: EventTypeLoginIdentityUniversalAuth}, Actor: PlatformActor()}))
	require.Empty(t, buffer.entries)

	projectID := "p"
	require.NoError(t, svc.CreateAuditLog(t.Context(), &CreateAuditLogDTO{Event: Event{Type: EventTypeGetSecret}, Actor: PlatformActor(), ProjectID: &projectID}))
	require.Len(t, buffer.entries, 1)
	require.Equal(t, orgID.String(), buffer.entries[0].orgID)

	other := uuid.New()
	require.NoError(t, svc.CreateAuditLog(t.Context(), &CreateAuditLogDTO{Event: Event{Type: EventTypeGetSecret}, Actor: PlatformActor(), ProjectID: &projectID, OrgID: &other}))
	require.Len(t, buffer.entries, 2)
	require.Empty(t, buffer.entries[1].projectName, "a project of another organization is treated as missing")
}
