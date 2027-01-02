package models_test

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/events/models"
)

var now = time.Date(2026, 8, 20, 18, 0, 0, 0, time.UTC)

func input() models.Input {
	return models.Input{
		ID:   uuid.MustParse("550e8400-e29b-41d4-a716-446655440000"),
		Type: "approval.workflow.request_opened",
		Data: map[string]any{"orgId": "org-1", "requestId": "req-1"},
	}
}

func rejection(t *testing.T, in models.Input) *models.RejectedError {
	t.Helper()
	_, err := models.NewEvent(in, now)
	var rejected *models.RejectedError
	require.True(t, errors.As(err, &rejected), "expected a RejectedError, got %v", err)
	return rejected
}

func TestNewEvent_KeepsIDTypeDataAndGivenTime(t *testing.T) {
	in := input()
	in.Time = time.Date(2026, 8, 20, 17, 42, 31, 0, time.UTC)

	event, err := models.NewEvent(in, now)

	require.NoError(t, err)
	require.Equal(t, in.ID, event.ID())
	require.Equal(t, in.Type, event.Type())
	require.JSONEq(t, `{"orgId":"org-1","requestId":"req-1"}`, string(event.Data()))
	require.Equal(t, in.Time, event.OccurredAt())
}

func TestNewEvent_OccurredNowWhenNoTimeIsGiven(t *testing.T) {
	event, err := models.NewEvent(input(), now)
	require.NoError(t, err)
	require.Equal(t, now, event.OccurredAt())
}

func TestNewEvent_RefusesMalformedEvents(t *testing.T) {
	noID := input()
	noID.ID = uuid.Nil
	require.Equal(t, models.RejectionInvalidEvent, rejection(t, noID).Reason)

	badType := input()
	badType.Type = "Not A Key"
	rejected := rejection(t, badType)
	require.Equal(t, models.RejectionInvalidEvent, rejected.Reason)
	require.Equal(t, "Not A Key", rejected.EventType)
	require.Contains(t, rejected.Error(), "Must be lowercase and dot-namespaced")

	notAnObject := input()
	notAnObject.Data = []string{"a"}
	require.Equal(t, models.RejectionInvalidEvent, rejection(t, notAnObject).Reason)

	noData := input()
	noData.Data = nil
	require.Equal(t, models.RejectionInvalidEvent, rejection(t, noData).Reason)
}

func TestNewEvent_RefusesDataOverTheSizeLimit(t *testing.T) {
	in := input()
	in.Data = map[string]string{"blob": strings.Repeat("x", models.MaxPayloadBytes+1)}

	rejected := rejection(t, in)

	require.Equal(t, models.RejectionDataTooLarge, rejected.Reason)
	require.Equal(t, in.Type, rejected.EventType)
	require.Contains(t, rejected.Error(), "over the 16384 byte limit")
}

func TestNewEvent_CountsBytesLikeJSONStringify(t *testing.T) {
	in := input()
	// Exactly at the limit once encoded as {"b":"<&...>"}; HTML escaping would push it over.
	in.Data = map[string]string{"b": strings.Repeat("<", models.MaxPayloadBytes-len(`{"b":""}`))}
	_, err := models.NewEvent(in, now)
	require.NoError(t, err)
}

func TestDefine_RefusesSegmentsThatAreNotLowerKebabCase(t *testing.T) {
	for _, parts := range [][3]string{
		{"Secrets", "secret", "modified"},
		{"secrets", "secret_import", "modified"},
		{"secrets", "secret", "modified.again"},
		{"secrets", "", "modified"},
	} {
		_, err := models.Define(parts[0], parts[1], parts[2], 1)
		require.ErrorContains(t, err, "must be lower-kebab-case")
	}
}

func TestDefine_RefusesNonPositiveVersions(t *testing.T) {
	for _, version := range []int{0, -1} {
		_, err := models.Define("secrets", "secret", "modified", version)
		require.ErrorContains(t, err, "must be a positive integer")
	}
}

func TestDefinitionBuild_NamesTheEventAndGivesEachItsOwnID(t *testing.T) {
	definition := models.MustDefine("secrets", "secret-import", "modified", 2)
	require.Equal(t, "com.infisical.secrets.secret-import.modified.v2", definition.Type())

	first := definition.Build(map[string]string{"projectId": "p"})
	second := definition.Build(map[string]string{"projectId": "p"})
	require.NotEqual(t, first.ID, second.ID)

	event, err := models.NewEvent(first, now)
	require.NoError(t, err)
	require.Equal(t, definition.Type(), event.Type())
}

func TestSourceOf_IsTheDomainOrTheFirstSegmentOfAnOlderName(t *testing.T) {
	require.Equal(t, "urn:infisical:secrets", models.SourceOf("com.infisical.secrets.secret.modified.v1"))
	require.Equal(t, "urn:infisical:identity", models.SourceOf("identity.authentication.auth-method-changed"))
}

func entry(attempts int) *models.Entry {
	return models.RestoreEntry(models.EntryRecord{
		ID: 1, Consumer: "alert", EventID: uuid.MustParse("550e8400-e29b-41d4-a716-446655440000"),
		EventType: "approval.workflow.request_opened", Payload: []byte(`{"orgId":"org-1"}`),
		OccurredAt: time.Date(2026, 8, 20, 17, 42, 31, 0, time.UTC),
		Status:     models.StatusProcessing, Attempts: attempts,
	})
}

func TestEntryIsFinalAttempt_OnlyOnTheLastAttempt(t *testing.T) {
	require.False(t, entry(models.MaxAttempts-2).IsFinalAttempt())
	require.True(t, entry(models.MaxAttempts-1).IsFinalAttempt())
}

func TestEntrySettle_DeliversWithoutCountingAnAttempt(t *testing.T) {
	e := entry(2)
	e.Settle(&models.Result{Status: models.ResultDelivered})
	require.Equal(t, models.StatusDelivered, e.Status())
	require.Equal(t, 2, e.Attempts())
	require.Empty(t, e.LastError())
}

func TestEntrySettle_RetriesLaterKeepingTheConsumersError(t *testing.T) {
	e := entry(0)
	e.Settle(&models.Result{Status: models.ResultRetry, Error: "slack 502"})
	require.Equal(t, models.StatusRetry, e.Status())
	require.Equal(t, 1, e.Attempts())
	require.Equal(t, "slack 502", e.LastError())
}

func TestEntrySettle_RetriesWhenTheConsumerReturnedNoResult(t *testing.T) {
	e := entry(0)
	e.Settle(nil)
	require.Equal(t, models.StatusRetry, e.Status())
	require.Equal(t, 1, e.Attempts())
	require.Equal(t, "Consumer returned no result for this event", e.LastError())
}

func TestEntrySettle_FailsForGoodWhenToldSoOrOnTheLastAttempt(t *testing.T) {
	terminal := entry(0)
	terminal.Settle(&models.Result{Status: models.ResultFailed, Error: "bad payload"})
	require.Equal(t, models.StatusFailed, terminal.Status())
	require.Equal(t, 1, terminal.Attempts())
	require.Equal(t, "bad payload", terminal.LastError())

	last := entry(models.MaxAttempts - 1)
	last.Settle(&models.Result{Status: models.ResultRetry, Error: "still down"})
	require.Equal(t, models.StatusFailed, last.Status())
	require.Equal(t, models.MaxAttempts, last.Attempts())
}

func TestEntryExpireClaim_BacksOffOrFailsOnTheLastAttempt(t *testing.T) {
	e := entry(0)
	e.ExpireClaim()
	require.Equal(t, models.StatusRetry, e.Status())
	require.Equal(t, 1, e.Attempts())
	require.Contains(t, e.LastError(), "claim went stale")

	last := entry(models.MaxAttempts - 1)
	last.ExpireClaim()
	require.Equal(t, models.StatusFailed, last.Status())
	require.Equal(t, models.MaxAttempts, last.Attempts())
}

func TestEntryDrawRetryDelay_DoublesTheBasePlusBoundedJitter(t *testing.T) {
	for attempts, base := range map[int]time.Duration{1: models.BackoffBase, 2: 2 * models.BackoffBase, 4: 8 * models.BackoffBase} {
		e := entry(attempts - 1)
		e.Settle(&models.Result{Status: models.ResultRetry})
		delay, ok := e.DrawRetryDelay()
		require.True(t, ok)
		require.GreaterOrEqual(t, delay, base)
		require.Less(t, delay, base+30*time.Second)
	}

	delivered := entry(0)
	delivered.Settle(&models.Result{Status: models.ResultDelivered})
	_, ok := delivered.DrawRetryDelay()
	require.False(t, ok)
}

func TestClaimSettle_GivesEachEntryItsResultAndRetriesTheRest(t *testing.T) {
	first := models.RestoreEntry(models.EntryRecord{ID: 1, EventID: uuid.New(), Status: models.StatusProcessing})
	second := models.RestoreEntry(models.EntryRecord{ID: 2, EventID: uuid.New(), Status: models.StatusProcessing})
	third := models.RestoreEntry(models.EntryRecord{ID: 3, EventID: uuid.New(), Status: models.StatusProcessing})
	claim := models.RestoreClaim(uuid.New(), []*models.Entry{first, second, third})

	claim.Settle([]models.Result{
		{EventID: second.EventID(), Status: models.ResultFailed, Error: "no"},
		{EventID: first.EventID(), Status: models.ResultDelivered},
	})

	require.Equal(t, models.StatusDelivered, first.Status())
	require.Equal(t, models.StatusFailed, second.Status())
	require.Equal(t, models.StatusRetry, third.Status())
	require.Equal(t, []int64{1, 2, 3}, claim.EntryIDs())
	require.False(t, claim.IsEmpty())
}
