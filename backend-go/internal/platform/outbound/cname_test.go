package outbound_test

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/outbound"
)

var errNoData = errors.New("no data")

type fakeResolver struct {
	lookup func(hostname string) (string, error)
	calls  int
}

func (f *fakeResolver) LookupCNAME(_ context.Context, hostname string) (string, error) {
	f.calls++
	return f.lookup(hostname)
}

func ignore(error, string) error { return nil }

func TestFollowCNAMEChain_FollowsToLastName(t *testing.T) {
	cnames := map[string]string{"app.example.com": "edge.example.net.", "edge.example.net": "origin.example.net"}
	resolver := &fakeResolver{lookup: func(h string) (string, error) {
		if target, ok := cnames[h]; ok {
			return target, nil
		}
		return "", errNoData
	}}
	got, err := outbound.FollowCNAMEChain(context.Background(), resolver, "app.example.com", ignore)
	require.NoError(t, err)
	assert.Equal(t, "origin.example.net", got)
}

func TestFollowCNAMEChain_StopsAtNameWhoseLookupFailed(t *testing.T) {
	servfail := errors.New("server failure")
	resolver := &fakeResolver{lookup: func(h string) (string, error) {
		if h == "app.example.com" {
			return "edge.example.net", nil
		}
		return "", servfail
	}}
	var failedAt string
	var failure error
	got, err := outbound.FollowCNAMEChain(context.Background(), resolver, "app.example.com", func(err error, h string) error {
		failure, failedAt = err, h
		return nil
	})
	require.NoError(t, err)
	assert.Equal(t, "edge.example.net", got)
	assert.Equal(t, "edge.example.net", failedAt)
	assert.ErrorIs(t, failure, servfail)
}

func TestFollowCNAMEChain_ReturnsWhatTheCallbackReturns(t *testing.T) {
	refused := errors.New("refused")
	resolver := &fakeResolver{lookup: func(string) (string, error) { return "", errors.New("server failure") }}
	_, err := outbound.FollowCNAMEChain(context.Background(), resolver, "app.example.com", func(error, string) error { return refused })
	require.ErrorIs(t, err, refused)
}

func TestFollowCNAMEChain_StopsAfterTenHopsOnALoop(t *testing.T) {
	resolver := &fakeResolver{lookup: func(h string) (string, error) {
		if h == "a.example.com" {
			return "b.example.com", nil
		}
		return "a.example.com", nil
	}}
	got, err := outbound.FollowCNAMEChain(context.Background(), resolver, "a.example.com", ignore)
	require.NoError(t, err)
	assert.Equal(t, "a.example.com", got)
	assert.Equal(t, 10, resolver.calls)
}
