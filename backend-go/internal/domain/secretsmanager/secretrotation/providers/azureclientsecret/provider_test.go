package azureclientsecret

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type fakeGraph struct {
	keys          []string
	added         []string
	displayNames  []string
	ends          []time.Time
	addErr        error
	listErr       error
	removeErrs    []error
	removeCalls   int
	checkedClient string
	checkErr      error
}

func (g *fakeGraph) AddPassword(_ context.Context, _, displayName string, end time.Time) (string, string, error) {
	if g.addErr != nil {
		return "", "", g.addErr
	}
	id := "key-" + string(rune('a'+len(g.added)))
	g.added = append(g.added, id)
	g.keys = append(g.keys, id)
	g.displayNames = append(g.displayNames, displayName)
	g.ends = append(g.ends, end)
	return id, "secret-" + id, nil
}

func (g *fakeGraph) ListPasswordKeyIDs(context.Context, string) ([]string, error) {
	return append([]string(nil), g.keys...), g.listErr
}

func (g *fakeGraph) RemovePassword(_ context.Context, _, keyID string) error {
	g.removeCalls++
	if len(g.removeErrs) > 0 {
		err := g.removeErrs[0]
		g.removeErrs = g.removeErrs[1:]
		if err != nil {
			return err
		}
	}
	for i, k := range g.keys {
		if k == keyID {
			g.keys = append(g.keys[:i], g.keys[i+1:]...)
			break
		}
	}
	return nil
}

func (g *fakeGraph) CheckClientSecret(_ context.Context, clientID, _ string) error {
	g.checkedClient = clientID
	return g.checkErr
}

var fixedNow = time.Date(2026, 3, 7, 10, 0, 0, 0, time.UTC)

func newProvider(t *testing.T, g *fakeGraph, interval int) (*Provider, *[]time.Duration) {
	t.Helper()
	p, err := New(g, json.RawMessage(`{"objectId":"obj","clientId":"client"}`), interval)
	require.NoError(t, err)
	var waits []time.Duration
	p.WithClock(func() time.Time { return fixedNow }, func(_ context.Context, d time.Duration) { waits = append(waits, d) })
	return p, &waits
}

func TestIssueAddsSecretWithExpiry(t *testing.T) {
	g := &fakeGraph{}
	p, _ := newProvider(t, g, 30)
	raw, err := p.Issue(context.Background(), nil)
	require.NoError(t, err)
	var c Credential
	require.NoError(t, json.Unmarshal(raw, &c))
	assert.Equal(t, Credential{ClientID: "client", ClientSecret: "secret-key-a", KeyID: "key-a"}, c)
	assert.Equal(t, "Infisical Rotated Secret (03-07-2026)", g.displayNames[0])
	assert.Equal(t, fixedNow.AddDate(0, 0, 63), g.ends[0])
}

func TestIssueRejectsIntervalOverFiveYears(t *testing.T) {
	p, _ := newProvider(t, &fakeGraph{}, 910)
	_, err := p.Issue(context.Background(), nil)
	require.EqualError(t, err, "Azure does not support token duration over 5 years")
}

func TestIssueReportsGraphError(t *testing.T) {
	p, _ := newProvider(t, &fakeGraph{addErr: &GraphError{Message: "Insufficient privileges"}}, 30)
	_, err := p.Issue(context.Background(), nil)
	require.EqualError(t, err, "Failed to add client secret to Azure app obj: Insufficient privileges")

	p, _ = newProvider(t, &fakeGraph{addErr: errors.New("missing keyId")}, 30)
	_, err = p.Issue(context.Background(), nil)
	require.EqualError(t, err, "Unable to validate connection: verify credentials")
}

func TestRotateRemovesInactiveSecret(t *testing.T) {
	g := &fakeGraph{keys: []string{"old"}}
	p, _ := newProvider(t, g, 30)
	raw, err := p.Rotate(context.Background(), nil, json.RawMessage(`{"keyId":"old"}`))
	require.NoError(t, err)
	assert.Contains(t, string(raw), `"keyId":"key-a"`)
	assert.Equal(t, []string{"key-a"}, g.keys)
}

func TestRotateRetriesConcurrentRequestErrors(t *testing.T) {
	concurrent := &GraphError{Message: "Too many Concurrent Requests"}
	g := &fakeGraph{keys: []string{"old"}, removeErrs: []error{concurrent, concurrent, nil}}
	p, waits := newProvider(t, g, 30)
	_, err := p.Rotate(context.Background(), nil, json.RawMessage(`{"keyId":"old"}`))
	require.NoError(t, err)
	assert.Equal(t, []time.Duration{2 * time.Second, 4 * time.Second}, *waits)
	assert.Equal(t, 3, g.removeCalls)
}

func TestRotateCleansUpNewSecretWhenRemovalFails(t *testing.T) {
	g := &fakeGraph{keys: []string{"old"}, removeErrs: []error{&GraphError{Message: "denied"}}}
	p, _ := newProvider(t, g, 30)
	_, err := p.Rotate(context.Background(), nil, json.RawMessage(`{"keyId":"old"}`))
	require.EqualError(t, err, "Failed to remove client secret with keyId old from app obj: denied")
	assert.Equal(t, []string{"old"}, g.keys, "the new secret is removed and the old one kept")

	g = &fakeGraph{keys: []string{"old"}, removeErrs: []error{&GraphError{Message: "denied"}, &GraphError{Message: "gone wrong"}}}
	p, _ = newProvider(t, g, 30)
	_, err = p.Rotate(context.Background(), nil, json.RawMessage(`{"keyId":"old"}`))
	require.EqualError(t, err, "Failed to remove client secret with keyId old from app obj: denied The newly created client secret with keyId key-a could not be cleaned up from app obj and may need to be removed manually: Failed to remove client secret with keyId key-a from app obj: gone wrong")
}

func TestRevokeSkipsMissingSecrets(t *testing.T) {
	g := &fakeGraph{keys: []string{"a"}}
	p, waits := newProvider(t, g, 30)
	require.NoError(t, p.Revoke(context.Background(), []json.RawMessage{json.RawMessage(`{"keyId":"a"}`), json.RawMessage(`{"keyId":"b"}`)}))
	assert.Empty(t, g.keys)
	assert.Equal(t, 1, g.removeCalls)
	assert.Len(t, *waits, 2)
}

func TestCheckUsesStoredClientID(t *testing.T) {
	g := &fakeGraph{checkErr: &GraphError{Message: "AADSTS7000215: Invalid client secret"}}
	p, _ := newProvider(t, g, 30)
	err := p.Check(context.Background(), json.RawMessage(`{"clientId":"stored","clientSecret":"s","keyId":"k"}`))
	require.EqualError(t, err, "Azure client credentials check failed: AADSTS7000215: Invalid client secret")
	assert.Equal(t, "stored", g.checkedClient)
}
