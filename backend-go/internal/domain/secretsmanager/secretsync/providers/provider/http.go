package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
)

// Request is one call to a destination API.
type Request struct {
	Method string
	URL    string
	Header http.Header
	Body   any
	// RawBody is sent as-is when set (form-encoded bodies).
	RawBody []byte
}

// Do sends the request with the egress client. A non-2xx answer is an *APIError carrying the body;
// out, when non-nil, receives the decoded JSON of a 2xx answer.
func Do(ctx context.Context, client *http.Client, r Request, out any) (*http.Response, error) {
	var body io.Reader
	switch {
	case r.RawBody != nil:
		body = bytes.NewReader(r.RawBody)
	case r.Body != nil:
		b, err := json.Marshal(r.Body)
		if err != nil {
			return nil, fmt.Errorf("encode %s %s: %w", r.Method, r.URL, err)
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, r.Method, r.URL, body)
	if err != nil {
		return nil, err
	}
	for k, v := range r.Header {
		req.Header[k] = v
	}
	if r.Body != nil && r.RawBody == nil && req.Header.Get("Content-Type") == "" {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		return res, err
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return res, &APIError{Status: res.StatusCode, Body: decodeBody(raw), Header: res.Header}
	}
	if out != nil && len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return res, fmt.Errorf("decode %s %s: %w", r.Method, r.URL, err)
		}
	}
	return res, nil
}

func decodeBody(raw []byte) any {
	var v any
	if json.Unmarshal(raw, &v) == nil {
		return v
	}
	if len(raw) == 0 {
		return nil
	}
	return string(raw)
}

// StatusOf returns the HTTP status of an *APIError anywhere in err's chain, or 0.
func StatusOf(err error) int {
	var apiErr *APIError
	if asAPIError(err, &apiErr) {
		return apiErr.Status
	}
	return 0
}
