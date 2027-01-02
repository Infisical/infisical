package clients_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/clients"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

type received struct {
	path    string
	headers http.Header
	body    string
}

// destination is a log intake that records what it was sent and answers status.
func destination(t *testing.T, status int) (*httptest.Server, *[]received) {
	t.Helper()
	var requests []received
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		requests = append(requests, received{path: r.URL.RequestURI(), headers: r.Header.Clone(), body: string(body)})
		if strings.HasSuffix(r.URL.Path, "/token") {
			_, _ = w.Write([]byte(`{"access_token":"azure-token"}`))
			return
		}
		w.WriteHeader(status)
	}))
	t.Cleanup(server.Close)
	return server, &requests
}

func localHTTP() *clients.HTTP { return clients.NewHTTP(egress.Policy{AllowInternal: true}) }

func raw(t *testing.T, credentials any) json.RawMessage {
	t.Helper()
	encoded, err := json.Marshal(credentials)
	require.NoError(t, err)
	return encoded
}

var createdAt = time.Date(2025, 3, 4, 5, 6, 7, 890_000_000, time.UTC)

func events() []clients.Event {
	return []clients.Event{
		{"id": "1", "createdAt": createdAt.Format(time.RFC3339Nano)},
		{"id": "2", "createdAt": createdAt.Format(time.RFC3339Nano)},
	}
}

func TestHTTP_BlocksInternalDestinationsUnlessTheInstanceAllowsThem(t *testing.T) {
	server, requests := destination(t, http.StatusOK)
	custom := clients.NewCustom(clients.NewHTTP(egress.Policy{}))
	_, err := custom.ValidateCredentials(context.Background(), raw(t, models.CustomCredentials{URL: server.URL, Headers: []models.CustomHeader{}}))
	var refusal *errutil.Error
	require.ErrorAs(t, err, &refusal)
	require.Equal(t, http.StatusBadRequest, refusal.Status)
	require.Equal(t, "Failed to connect with upstream source: Local IPs not allowed as URL", refusal.Message)
	require.Empty(t, *requests)
}

func TestCustom_TestSendBatchAndSingle(t *testing.T) {
	server, requests := destination(t, http.StatusOK)
	custom := clients.NewCustom(localHTTP())
	credentials := raw(t, models.CustomCredentials{URL: server.URL + "/hook", Headers: []models.CustomHeader{{Key: "X-Token", Value: "secret"}}})

	stored, err := custom.ValidateCredentials(context.Background(), credentials)
	require.NoError(t, err)
	require.JSONEq(t, string(credentials), string(stored))
	require.NoError(t, custom.SendBatch(context.Background(), credentials, events()))
	require.NoError(t, custom.SendOne(context.Background(), credentials, events()[0]))
	require.NoError(t, custom.SendBatch(context.Background(), credentials, nil))

	require.Len(t, *requests, 3)
	require.JSONEq(t, `{"ping":"ok"}`, (*requests)[0].body)
	require.Equal(t, "secret", (*requests)[0].headers.Get("X-Token"))
	require.Equal(t, "application/json", (*requests)[0].headers.Get("Content-Type"))
	var batch []map[string]any
	require.NoError(t, json.Unmarshal([]byte((*requests)[1].body), &batch))
	require.Len(t, batch, 2)
	require.JSONEq(t, `{"id":"1","createdAt":"2025-03-04T05:06:07.89Z"}`, (*requests)[2].body)

	require.Equal(t, "127.0.0.1", custom.DestinationHost(credentials))
	sanitized, err := custom.Sanitize(credentials)
	require.NoError(t, err)
	require.JSONEq(t, `{"url":"`+server.URL+`/hook","headers":[{"key":"X-Token","value":"******"}]}`, string(raw(t, sanitized)))
}

func TestCustom_ARefusingDestinationIsABadRequest(t *testing.T) {
	server, _ := destination(t, http.StatusUnauthorized)
	custom := clients.NewCustom(localHTTP())
	credentials := raw(t, models.CustomCredentials{URL: server.URL, Headers: []models.CustomHeader{}})
	_, err := custom.ValidateCredentials(context.Background(), credentials)
	var refusal *errutil.Error
	require.ErrorAs(t, err, &refusal)
	require.Equal(t, "Failed to connect with upstream source: Request failed with status code 401", refusal.Message)
	require.EqualError(t, custom.SendBatch(context.Background(), credentials, events()), "Request failed with status code 401")
}

func TestCustom_RestoreMaskedValuesKeepsStoredHeadersAndDropsUnknownOnes(t *testing.T) {
	custom := clients.NewCustom(localHTTP())
	stored := raw(t, models.CustomCredentials{URL: "https://old", Headers: []models.CustomHeader{{Key: "Keep", Value: "stored"}}})
	reads := 0
	readStored := func() (json.RawMessage, error) { reads++; return stored, nil }

	unmasked := raw(t, models.CustomCredentials{URL: "https://new", Headers: []models.CustomHeader{{Key: "Keep", Value: "fresh"}}})
	restored, err := custom.RestoreMaskedValues(unmasked, readStored)
	require.NoError(t, err)
	require.JSONEq(t, string(unmasked), string(restored))
	require.Zero(t, reads, "an update with no masked values never decrypts")

	masked := raw(t, models.CustomCredentials{URL: "https://new", Headers: []models.CustomHeader{
		{Key: "Keep", Value: "******"}, {Key: "Gone", Value: "******"}, {Key: "New", Value: "n"},
	}})
	restored, err = custom.RestoreMaskedValues(masked, readStored)
	require.NoError(t, err)
	require.JSONEq(t, `{"url":"https://new","headers":[{"key":"Keep","value":"stored"},{"key":"New","value":"n"}]}`, string(restored))
}

func TestCriblAndSumoLogic_BatchIsNewlineDelimitedJSON(t *testing.T) {
	server, requests := destination(t, http.StatusOK)
	cribl := clients.NewCribl(localHTTP())
	criblCredentials := raw(t, models.CriblCredentials{URL: server.URL, Token: "cribl-token"})
	require.NoError(t, cribl.SendBatch(context.Background(), criblCredentials, events()))
	require.NoError(t, cribl.SendOne(context.Background(), criblCredentials, events()[0]))

	sumo := clients.NewSumoLogic(localHTTP())
	sumoCredentials := raw(t, models.SumoLogicCredentials{URL: server.URL, Token: "sumo-token"})
	require.NoError(t, sumo.SendBatch(context.Background(), sumoCredentials, events()))

	require.Len(t, *requests, 3)
	require.Len(t, strings.Split((*requests)[0].body, "\n"), 2)
	require.Equal(t, "application/x-ndjson", (*requests)[0].headers.Get("Content-Type"))
	require.Equal(t, "Bearer cribl-token", (*requests)[0].headers.Get("Authorization"))
	require.Equal(t, "application/json", (*requests)[1].headers.Get("Content-Type"))
	require.Equal(t, "sumo-token", (*requests)[2].headers.Get("x-sumo-token"))
	require.Len(t, strings.Split((*requests)[2].body, "\n"), 2)

	sanitized, err := sumo.Sanitize(sumoCredentials)
	require.NoError(t, err)
	require.Equal(t, "******", sanitized.(map[string]any)["token"]) //nolint:forcetypeassert // test
	kept, err := sumo.RestoreMaskedValues(raw(t, models.SumoLogicCredentials{URL: "https://new", Token: "******"}),
		func() (json.RawMessage, error) { return sumoCredentials, nil })
	require.NoError(t, err)
	require.JSONEq(t, `{"url":"https://new","token":"sumo-token"}`, string(kept))
}

func TestDatadog_EventsCarryTheInstanceTags(t *testing.T) {
	server, requests := destination(t, http.StatusAccepted)
	datadog := clients.NewDatadog(localHTTP(), clients.Config{SiteURL: "https://app.example.com:8443", NodeEnv: "production"})
	credentials := raw(t, models.DatadogCredentials{URL: server.URL, Token: "dd-key"})
	require.NoError(t, datadog.SendBatch(context.Background(), credentials, events()))

	var batch []map[string]any
	require.NoError(t, json.Unmarshal([]byte((*requests)[0].body), &batch))
	require.Equal(t, map[string]any{
		"id": "1", "createdAt": "2025-03-04T05:06:07.89Z", "hostname": "app.example.com",
		"ddsource": "infisical", "service": "infisical", "ddtags": "env:production",
	}, batch[0])
	require.Equal(t, "dd-key", (*requests)[0].headers.Get("DD-API-KEY"))

	unset := clients.NewDatadog(localHTTP(), clients.Config{})
	_, err := unset.ValidateCredentials(context.Background(), credentials)
	require.NoError(t, err)
	require.JSONEq(t, `{"ping":"ok","hostname":"infisical","ddsource":"infisical","service":"infisical","ddtags":"env:unknown"}`, (*requests)[1].body)
}

// Ported from clients/splunk/client.test.ts.
func TestSplunk_BatchIsConcatenatedHECEventsStampedWithTheEventTime(t *testing.T) {
	server, requests := destination(t, http.StatusOK)
	splunk := clients.NewSplunk(localHTTP(), clients.Config{SiteURL: "https://app.example.com:8443"})
	splunk.CollectorURL = func(*models.SplunkCredentials) string { return server.URL + "/services/collector/event" }
	sendTime := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)
	splunk.Now = func() time.Time { return sendTime }
	credentials := raw(t, models.SplunkCredentials{Hostname: "splunk.example.com", Token: "hec"})

	batch := append(events(), clients.Event{"id": "3"}, clients.Event{"id": "4", "createdAt": "not a date"})
	require.NoError(t, splunk.SendBatch(context.Background(), credentials, batch))

	require.Equal(t, "Splunk hec", (*requests)[0].headers.Get("Authorization"))
	decoder := json.NewDecoder(strings.NewReader((*requests)[0].body))
	var hec []map[string]any
	for decoder.More() {
		var event map[string]any
		require.NoError(t, decoder.Decode(&event))
		hec = append(hec, event)
	}
	require.Len(t, hec, 4)
	require.InDelta(t, float64(createdAt.UnixMilli())/1000, hec[0]["time"], 0.0001)
	require.InDelta(t, float64(sendTime.Unix()), hec[2]["time"], 0.0001)
	require.InDelta(t, float64(sendTime.Unix()), hec[3]["time"], 0.0001)
	require.Equal(t, "app.example.com:8443", hec[0]["host"])
	require.Equal(t, "infisical", hec[0]["source"])
	require.Equal(t, "_json", hec[0]["sourcetype"])
	require.Equal(t, "1", hec[0]["event"].(map[string]any)["id"]) //nolint:forcetypeassert // test

	require.Equal(t, "splunk.example.com", splunk.DestinationHost(credentials))
}

func TestSplunk_AnUpdateWithoutAPortKeepsTheStoredOne(t *testing.T) {
	splunk := clients.NewSplunk(localHTTP(), clients.Config{})
	port := 9999
	stored := raw(t, models.SplunkCredentials{Hostname: "old", Port: &port, Token: "hec"})
	kept, err := splunk.RestoreMaskedValues(raw(t, models.SplunkCredentials{Hostname: "new", Token: "hec2"}),
		func() (json.RawMessage, error) { return stored, nil })
	require.NoError(t, err)
	require.JSONEq(t, `{"hostname":"new","port":9999,"token":"hec2"}`, string(kept))

	sanitized, err := splunk.Sanitize(kept)
	require.NoError(t, err)
	require.JSONEq(t, `{"hostname":"new","port":9999}`, string(raw(t, sanitized)))
}

func TestAzure_FetchesATokenThenPostsToTheDataCollectionRule(t *testing.T) {
	server, requests := destination(t, http.StatusNoContent)
	azure := clients.NewAzure(localHTTP())
	azure.TokenURL = func(tenantID string) string { return server.URL + "/" + tenantID + "/token" }
	credentials := raw(t, models.AzureCredentials{
		TenantID: "tenant", ClientID: "client", ClientSecret: "secret", DCEURL: server.URL, DCRID: "dcr-1", CLTName: "Logs",
	})
	require.NoError(t, azure.SendBatch(context.Background(), credentials, events()))

	require.Len(t, *requests, 2)
	require.Equal(t, "/tenant/token", (*requests)[0].path)
	require.Contains(t, (*requests)[0].body, "client_secret=secret")
	require.Contains(t, (*requests)[0].body, "scope=https%3A%2F%2Fmonitor.azure.com%2F.default")
	require.Equal(t, "/dataCollectionRules/dcr-1/streams/Custom-Logs_CL?api-version=2023-01-01", (*requests)[1].path)
	require.Equal(t, "Bearer azure-token", (*requests)[1].headers.Get("Authorization"))
	var batch []map[string]any
	require.NoError(t, json.Unmarshal([]byte((*requests)[1].body), &batch))
	require.Equal(t, "2025-03-04T05:06:07.890Z", batch[0]["TimeGenerated"])

	sanitized, err := azure.Sanitize(credentials)
	require.NoError(t, err)
	require.NotContains(t, string(raw(t, sanitized)), "secret")
}
