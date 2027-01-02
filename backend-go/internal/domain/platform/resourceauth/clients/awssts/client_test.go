package awssts

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
)

var testLogin = models.LoginContext{ResourceID: "res-1", OrgID: "org-1", ResourceName: "edge"}

type fakeDoer struct {
	status  int
	body    string
	err     error
	request *http.Request
	sent    string
}

func (f *fakeDoer) Do(req *http.Request) (*http.Response, error) {
	f.request = req
	raw, _ := io.ReadAll(req.Body)
	f.sent = string(raw)
	if f.err != nil {
		return nil, f.err
	}
	return &http.Response{StatusCode: f.status, Body: io.NopCloser(strings.NewReader(f.body)), Header: http.Header{}}, nil
}

const callerIdentityBody = `{"GetCallerIdentityResponse":{"GetCallerIdentityResult":{"Account":"123456789012","Arn":"arn:aws:sts::123456789012:assumed-role/gw/i-0abc","UserId":"AROA:i-0abc"},"ResponseMetadata":{"RequestId":"r"}}}`

func signed(t *testing.T, method, body string, headers map[string]any) SignedRequest {
	t.Helper()
	raw, err := json.Marshal(headers)
	if err != nil {
		t.Fatal(err)
	}
	return SignedRequest{
		HTTPRequestMethod: method,
		RequestBody:       base64.StdEncoding.EncodeToString([]byte(body)),
		RequestHeaders:    base64.StdEncoding.EncodeToString(raw),
	}
}

func authorization(region string) string {
	return "AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20260101/" + region + "/sts/aws4_request, SignedHeaders=host;x-amz-date, Signature=abc"
}

const getCallerIdentity = "Action=GetCallerIdentity&Version=2011-06-15"

func newClient(doer *fakeDoer) *Client {
	return New(slog.New(slog.NewTextHandler(io.Discard, nil)), doer)
}

func wantRefusal(t *testing.T, err error, reason models.LoginFailureReason, message string) {
	t.Helper()
	var refusal *models.LoginRefusalError
	if !errors.As(err, &refusal) || refusal.Reason != reason || refusal.Message != message {
		t.Fatalf("want %s %q, got %v", reason, message, err)
	}
	if refusal.Details["resourceId"] != "res-1" {
		t.Fatalf("refusal lacks the login context: %+v", refusal.Details)
	}
}

func TestGetCallerIdentity_ReplaysToTheRegionalHost(t *testing.T) {
	doer := &fakeDoer{status: 200, body: callerIdentityBody}
	account, arn, err := newClient(doer).GetCallerIdentity(t.Context(), signed(t, "POST", getCallerIdentity, map[string]any{
		"Authorization": authorization("eu-west-1"), "Host": "sts.eu-west-1.amazonaws.com", "X-Amz-Date": "20260101T000000Z",
		"Content-Length": "43", "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
	}), testLogin)
	if err != nil {
		t.Fatalf("GetCallerIdentity: %v", err)
	}
	if account != "123456789012" || arn != "arn:aws:sts::123456789012:assumed-role/gw/i-0abc" {
		t.Fatalf("got %q %q", account, arn)
	}
	if doer.request.Method != http.MethodPost || doer.request.URL.String() != "https://sts.eu-west-1.amazonaws.com" || doer.sent != getCallerIdentity {
		t.Fatalf("unexpected request %s %s %q", doer.request.Method, doer.request.URL, doer.sent)
	}
	if doer.request.Header.Get("Authorization") != authorization("eu-west-1") || doer.request.Header.Get("X-Amz-Date") == "" {
		t.Fatalf("signed headers were not forwarded: %v", doer.request.Header)
	}
	if doer.request.Header.Get("Content-Length") != "" {
		t.Fatal("framing headers must be left to the HTTP client")
	}
}

func TestGetCallerIdentity_GlobalHostOnlyForUsEast1(t *testing.T) {
	doer := &fakeDoer{status: 200, body: callerIdentityBody}
	_, _, err := newClient(doer).GetCallerIdentity(t.Context(), signed(t, "POST", getCallerIdentity, map[string]any{
		"Authorization": authorization("us-east-1"), "Host": "sts.amazonaws.com",
	}), testLogin)
	if err != nil || doer.request.URL.Host != "sts.amazonaws.com" {
		t.Fatalf("got %v, host %v", err, doer.request)
	}

	doer = &fakeDoer{status: 200, body: callerIdentityBody}
	_, _, err = newClient(doer).GetCallerIdentity(t.Context(), signed(t, "POST", getCallerIdentity, map[string]any{
		"Authorization": authorization("eu-west-1"), "Host": "sts.amazonaws.com",
	}), testLogin)
	wantRefusal(t, err, models.ReasonAwsMalformedRequest, "Signed STS request has an invalid host header")
}

func TestGetCallerIdentity_MalformedRequests(t *testing.T) {
	good := map[string]any{"Authorization": authorization("us-east-1")}
	cases := []struct {
		name    string
		request SignedRequest
		message string
	}{
		{"another action", signed(t, "POST", "Action=AssumeRole&Version=2011-06-15", good), "Signed STS request must be a POST of Action=GetCallerIdentity"},
		{"two actions", signed(t, "POST", getCallerIdentity+"&Action=AssumeRole", good), "Signed STS request must be a POST of Action=GetCallerIdentity"},
		{"a GET", signed(t, "GET", getCallerIdentity, good), "Signed STS request must be a POST of Action=GetCallerIdentity"},
		{"headers not base64 JSON", SignedRequest{HTTPRequestMethod: "POST", RequestBody: base64.StdEncoding.EncodeToString([]byte(getCallerIdentity)), RequestHeaders: "!!!"},
			"Signed STS request headers must be base64-encoded JSON"},
		{"a foreign host", signed(t, "POST", getCallerIdentity, map[string]any{"Authorization": authorization("us-east-1"), "Host": "evil.example.com"}),
			"Signed STS request has an invalid host header"},
		{"a second host spelling", signed(t, "POST", getCallerIdentity, map[string]any{"Authorization": authorization("us-east-1"), "Host": "sts.us-east-1.amazonaws.com", "host ": "evil.example.com"}), //nolint:gocritic // the stray space is the case under test
			"Signed STS request has an invalid host header"},
		{"a region that is another service", signed(t, "POST", getCallerIdentity, map[string]any{"Authorization": authorization("s3")}), "Invalid AWS region"},
		{"no authorization", signed(t, "POST", getCallerIdentity, map[string]any{}), "Invalid AWS region"},
		{"a non-string header", signed(t, "POST", getCallerIdentity, map[string]any{"Authorization": authorization("us-east-1"), "X-Amz-Date": 5}),
			"Signed STS request has an invalid x-amz-date header"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			doer := &fakeDoer{status: 200, body: callerIdentityBody}
			_, _, err := newClient(doer).GetCallerIdentity(t.Context(), tc.request, testLogin)
			wantRefusal(t, err, models.ReasonAwsMalformedRequest, tc.message)
			if doer.request != nil {
				t.Fatal("a malformed request must not be sent to STS")
			}
		})
	}
}

func TestGetCallerIdentity_StsFailures(t *testing.T) {
	request := signed(t, "POST", getCallerIdentity, map[string]any{"Authorization": authorization("us-east-1")})
	for name, doer := range map[string]*fakeDoer{
		"signature rejected": {status: 403, body: `{"Error":{"Code":"SignatureDoesNotMatch"}}`},
		"network error":      {err: errors.New("dial tcp: connection refused")},
		"unexpected body":    {status: 200, body: `<xml/>`},
	} {
		t.Run(name, func(t *testing.T) {
			_, _, err := newClient(doer).GetCallerIdentity(t.Context(), request, testLogin)
			wantRefusal(t, err, models.ReasonAwsStsRequestFailed, "STS verification failed")
		})
	}
}
