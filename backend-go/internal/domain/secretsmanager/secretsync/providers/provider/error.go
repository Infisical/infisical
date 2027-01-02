package provider

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
)

// Error is a failure the sync status reports (SecretSyncError in TS). Permanent stops the queue
// from retrying the run (shouldRetry: false).
type Error struct {
	SecretKey string
	Message   string
	Permanent bool
	Err       error
}

func (e *Error) Error() string {
	if e.Message != "" {
		return e.Message
	}
	if e.Err != nil {
		return e.Err.Error()
	}
	return "secret sync failed"
}

func (e *Error) Unwrap() error { return e.Err }

// APIError is a non-2xx answer from a destination API. Body is the decoded JSON body when it had
// one, or the raw text otherwise, matching what TS shows from an AxiosError's response.data.
type APIError struct {
	Status int
	Body   any
	Header http.Header
}

func (e *APIError) Error() string {
	b, err := json.Marshal(e.Body)
	if err != nil || e.Body == nil {
		return "request failed with status code " + itoa(e.Status)
	}
	return string(b)
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func asAPIError(err error, target **APIError) bool { return errors.As(err, target) }

// ErrGatewayUnsupported is returned for a connection routed through a gateway.
var ErrGatewayUnsupported = &Error{
	Message:   "Secret syncs through a gateway are not available in this build yet",
	Permanent: true,
}

// NoImport is the error Get returns for a destination that cannot import secrets.
func NoImport(destination Slug) error {
	return fmt.Errorf("%s does not support importing secrets.", destination.Name())
}
