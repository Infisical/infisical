package pki

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

type doerFunc func(*http.Request) (*http.Response, error)

func (f doerFunc) Do(r *http.Request) (*http.Response, error) { return f(r) }

// readRequest reads a certificate request from a client whose every answer is a 200
// with body.
func readRequest(t *testing.T, body string) func(context.Context) (*api.GetCertificateRequestResponse, int, []byte, error) {
	t.Helper()
	c, err := api.NewClientWithResponses("http://pki.test", api.WithHTTPClient(doerFunc(func(*http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(body)),
		}, nil
	})))
	require.NoError(t, err)
	return func(ctx context.Context) (*api.GetCertificateRequestResponse, int, []byte, error) {
		return ReadResponse(ctx, func(ctx context.Context) (*api.GetCertificateRequestResponse, error) {
			return c.GetCertificateRequestWithResponse(ctx, uuid.New())
		})
	}
}

func TestReadResponse(t *testing.T) {
	t.Run("keeps the status and body of a 200 that does not decode", func(t *testing.T) {
		_, status, body, err := readRequest(t, `{"status":`)(t.Context())
		require.Error(t, err)
		require.Equal(t, http.StatusOK, status)
		require.Equal(t, `{"status":`, string(body))
	})

	t.Run("decodes a valid 200", func(t *testing.T) {
		res, status, _, err := readRequest(t, `{"status":"issued"}`)(t.Context())
		require.NoError(t, err)
		require.Equal(t, http.StatusOK, status)
		require.NotNil(t, res.JSON200)
		require.Equal(t, api.GetCertificateRequest200JSONResponseBodyStatusIssued, res.JSON200.Status)
	})
}

func TestPollOnce(t *testing.T) {
	t.Run("ends the wait with the body on a 200 that does not decode", func(t *testing.T) {
		_, stop, err := pollOnce(t.Context(), "reading the request", readRequest(t, `{"status":`), func(*api.GetCertificateRequestResponse) bool { return false })

		require.True(t, stop)
		require.ErrorContains(t, err, `reading the request returned an unexpected 200`)
		require.ErrorContains(t, err, `{"status":`)
	})
}

func TestWaitDescribed(t *testing.T) {
	t.Run("names the last request read when a later read fails before the deadline", func(t *testing.T) {
		calls := 0
		c, err := api.NewClientWithResponses("http://pki.test", api.WithHTTPClient(doerFunc(func(*http.Request) (*http.Response, error) {
			calls++
			status, body := http.StatusOK, `{"status":"pending","pendingMessage":"AWS ACM is validating DNS records"}`
			if calls > 1 {
				status, body = http.StatusServiceUnavailable, `{"message":"try again"}`
			}
			return &http.Response{
				StatusCode: status,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(body)),
			}, nil
		})))
		require.NoError(t, err)
		read := func(ctx context.Context) (*api.GetCertificateRequestResponse, int, []byte, error) {
			return ReadResponse(ctx, func(ctx context.Context) (*api.GetCertificateRequestResponse, error) {
				return c.GetCertificateRequestWithResponse(ctx, uuid.New())
			})
		}

		_, err = waitDescribed(t.Context(), "reading the request", read, func(*api.GetCertificateRequestResponse) bool { return false }, describeRequest,
			wait.Timeout(200*time.Millisecond), wait.Interval(10*time.Millisecond))

		require.Greater(t, calls, 1)
		require.ErrorContains(t, err, `last read still pending`)
		require.ErrorContains(t, err, `pending message "AWS ACM is validating DNS records"`)
		require.ErrorContains(t, err, `returned 503`)
	})
}
