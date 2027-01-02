package anthropic

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/platform/httpclient"
)

type fakeSender struct {
	requests []*httpclient.Request
	replies  []*httpclient.Response
	err      error
}

func (f *fakeSender) Do(_ context.Context, req *httpclient.Request) (*httpclient.Response, error) {
	f.requests = append(f.requests, req)
	if f.err != nil {
		return nil, f.err
	}
	reply := f.replies[0]
	f.replies = f.replies[1:]
	return reply, nil
}

func newClient(sender Sender) *Client {
	return New(slog.New(slog.NewTextHandler(io.Discard, nil)), sender)
}

func TestListModelsFollowsPages(t *testing.T) {
	sender := &fakeSender{replies: []*httpclient.Response{
		{StatusCode: 200, Body: []byte(`{"data":[{"id":"a"},{"id":"b"}],"has_more":true,"last_id":"b"}`)},
		{StatusCode: 200, Body: []byte(`{"data":[{"id":"c"}],"has_more":false,"last_id":"c"}`)},
	}}
	ids, err := newClient(sender).ListModels(context.Background(), "key-1")
	if err != nil || strings.Join(ids, ",") != "a,b,c" {
		t.Fatalf("ids = %v, err = %v", ids, err)
	}
	first, second := sender.requests[0], sender.requests[1]
	if first.URL != "https://api.anthropic.com/v1/models?limit=1000" || second.URL != "https://api.anthropic.com/v1/models?after_id=b&limit=1000" {
		t.Fatalf("urls = %s, %s", first.URL, second.URL)
	}
	if first.Header.Get("x-api-key") != "key-1" || first.Header.Get("anthropic-version") != "2023-06-01" || first.Method != http.MethodGet {
		t.Fatalf("headers = %v", first.Header)
	}
}

func TestListModelsStopsAfterFivePages(t *testing.T) {
	sender := &fakeSender{}
	for range 6 {
		sender.replies = append(sender.replies, &httpclient.Response{StatusCode: 200, Body: []byte(`{"data":[{"id":"m"}],"has_more":true,"last_id":"m"}`)})
	}
	ids, err := newClient(sender).ListModels(context.Background(), "k")
	if err != nil || len(ids) != 5 || len(sender.requests) != 5 {
		t.Fatalf("ids = %d, requests = %d, err = %v", len(ids), len(sender.requests), err)
	}
}

func TestCreateMessage(t *testing.T) {
	sender := &fakeSender{replies: []*httpclient.Response{{StatusCode: 200, Body: []byte(
		`{"id":"msg","model":"m","stop_reason":"tool_use","content":[{"type":"tool_use","id":"t1","name":"answer","input":{"a":1}}]}`)}}}
	reply, err := newClient(sender).CreateMessage(context.Background(), "k", &MessageRequest{
		Model: "m", MaxTokens: 10, System: "sys", Messages: []Message{{Role: "user", Content: "hi"}},
		ToolChoice: &ToolChoice{Type: "auto"},
	}, time.Second)
	if err != nil || reply.StopReason != "tool_use" || string(reply.Content[0].Input) != `{"a":1}` {
		t.Fatalf("reply = %+v, err = %v", reply, err)
	}
	sent := sender.requests[0]
	if sent.Method != http.MethodPost || sent.URL != "https://api.anthropic.com/v1/messages" || !sent.NoRetry {
		t.Fatalf("request = %+v", sent)
	}
	var body map[string]any
	if err := json.Unmarshal(sent.Body, &body); err != nil {
		t.Fatal(err)
	}
	if body["model"] != "m" || body["system"] != "sys" || body["tools"] != nil {
		t.Fatalf("body = %s", sent.Body)
	}
}

func TestErrorMessage(t *testing.T) {
	cases := []struct {
		err  error
		want string
		code string
	}{
		{&CallError{TimedOut: true}, "Anthropic didn't respond in time", "ECONNABORTED"},
		{&CallError{Canceled: true}, "The request to Anthropic was cancelled", "ERR_CANCELED"},
		{&CallError{Status: 401, Detail: "invalid x-api-key"}, "Anthropic rejected the connection's API key", "ERR_BAD_RESPONSE"},
		{&CallError{Status: 403}, "The connection's Anthropic API key doesn't have permission for this", "ERR_BAD_RESPONSE"},
		{&CallError{Status: 429}, "Anthropic rate limited the request. Try again shortly", "ERR_BAD_RESPONSE"},
		{&CallError{Status: 529}, "Anthropic is overloaded. Try again shortly", "ERR_BAD_RESPONSE"},
		{&CallError{Status: 400, Detail: strings.Repeat("x", 400)}, strings.Repeat("x", 300), "ERR_BAD_RESPONSE"},
		{&CallError{Status: 500, Detail: "  "}, "Anthropic responded with status 500", "ERR_BAD_RESPONSE"},
		{&CallError{Cause: errors.New("dial")}, "Couldn't reach Anthropic", ""},
		{errors.New("boom"), "Couldn't reach Anthropic", ""},
	}
	for _, c := range cases {
		if got := ErrorMessage(c.err); got != c.want {
			t.Errorf("ErrorMessage(%v) = %q, want %q", c.err, got, c.want)
		}
		var call *CallError
		if errors.As(c.err, &call) && call.Code() != c.code {
			t.Errorf("Code = %q, want %q", call.Code(), c.code)
		}
	}
}

func TestSendMapsFailures(t *testing.T) {
	refused := &fakeSender{replies: []*httpclient.Response{{StatusCode: 400, Body: []byte(`{"error":{"message":"model: not found"}}`)}}}
	_, err := newClient(refused).ListModels(context.Background(), "k")
	var call *CallError
	if !errors.As(err, &call) || call.Status != 400 || call.Detail != "model: not found" {
		t.Fatalf("err = %#v", err)
	}
	_, err = newClient(&fakeSender{err: context.DeadlineExceeded}).ListModels(context.Background(), "k")
	if !errors.As(err, &call) || !call.TimedOut {
		t.Fatalf("err = %#v", err)
	}
}
