package breachedpassword

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpclient"
)

// SHA-1 of "password" is 5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8.
const (
	passwordPrefix = "5BAA6"
	passwordSuffix = "1E4C9B93F3F0682250B6CF8331B7EE68FD8"
)

type fakeHTTP struct {
	requests []httpclient.Request
	body     string
	status   int
	err      error
}

func (f *fakeHTTP) Do(_ context.Context, req *httpclient.Request) (*httpclient.Response, error) {
	f.requests = append(f.requests, *req)
	if f.err != nil {
		return nil, f.err
	}
	status := f.status
	if status == 0 {
		status = http.StatusOK
	}
	return &httpclient.Response{StatusCode: status, Body: []byte(f.body)}, nil
}

func newChecker(client *fakeHTTP, logs io.Writer) *Checker {
	return NewChecker(slog.New(slog.NewTextHandler(logs, nil)), client, true)
}

func TestIsBreached_SendsOnlyTheHashPrefixAndAsksForPadding(t *testing.T) {
	client := &fakeHTTP{}
	newChecker(client, io.Discard).IsBreached(context.Background(), "password")

	require.Len(t, client.requests, 1)
	assert.Equal(t, "https://api.pwnedpasswords.com/range/"+passwordPrefix, client.requests[0].URL)
	assert.Equal(t, "true", client.requests[0].Header.Get("Add-Padding"))
	assert.True(t, client.requests[0].NoRetry)
}

func TestIsBreached(t *testing.T) {
	ctx := context.Background()
	other := "0018A45C4D1DEF81644B54AB7F969B88D65:3\r\n"

	found := &fakeHTTP{body: other + passwordSuffix + ":52256179\r\n"}
	assert.True(t, newChecker(found, io.Discard).IsBreached(ctx, "password"))

	lowercase := &fakeHTTP{body: "1e4c9b93f3f0682250b6cf8331b7ee68fd8:7"}
	assert.True(t, newChecker(lowercase, io.Discard).IsBreached(ctx, "password"))

	padding := &fakeHTTP{body: other + passwordSuffix + ":0\r\n"}
	assert.False(t, newChecker(padding, io.Discard).IsBreached(ctx, "password"), "a padding record carries a zero count")

	absent := &fakeHTTP{body: other}
	assert.False(t, newChecker(absent, io.Discard).IsBreached(ctx, "password"))
}

func TestIsBreached_FailsOpenAndLogs(t *testing.T) {
	var logs bytes.Buffer
	failing := &fakeHTTP{err: errors.New("connection refused")}
	assert.False(t, newChecker(failing, &logs).IsBreached(context.Background(), "password"))
	assert.Contains(t, logs.String(), "Have I Been Pwned lookup failed")

	unavailable := &fakeHTTP{status: http.StatusServiceUnavailable, body: passwordSuffix + ":5"}
	assert.False(t, newChecker(unavailable, io.Discard).IsBreached(context.Background(), "password"))
}

func TestIsBreached_DisabledMakesNoRequest(t *testing.T) {
	client := &fakeHTTP{body: passwordSuffix + ":5"}
	checker := NewChecker(slog.New(slog.NewTextHandler(io.Discard, nil)), client, false)

	assert.False(t, checker.IsBreached(context.Background(), "password"))
	assert.Empty(t, client.requests)
}

func TestCheck(t *testing.T) {
	ctx := context.Background()
	err := newChecker(&fakeHTTP{body: passwordSuffix + ":5"}, io.Discard).Check(ctx, "password")
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	assert.Equal(t, http.StatusBadRequest, apiErr.Status)
	assert.Equal(t, "BREACHED_PASSWORD", apiErr.Name)
	assert.Equal(t, Message, apiErr.Message)

	assert.NoError(t, newChecker(&fakeHTTP{}, io.Discard).Check(ctx, "password"))
}

func TestEnabled(t *testing.T) {
	on, off := true, false
	assert.False(t, Enabled(&config.Config{}), "self-hosted instances opt in")
	assert.True(t, Enabled(&config.Config{IsCloud: true}))
	assert.True(t, Enabled(&config.Config{InfisicalDedicated: true}))
	assert.True(t, Enabled(&config.Config{BreachedPasswordCheckEnabled: &on}))
	assert.False(t, Enabled(&config.Config{IsCloud: true, BreachedPasswordCheckEnabled: &off}))
}
