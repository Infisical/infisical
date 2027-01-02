package provider

import "encoding/json"

// Error is a failure the sync status reports (SecretSyncError in TS). Detail is what the destination
// answered, shown to the user; ShouldRetry false stops the queue from retrying the run.
type Error struct {
	SecretKey   string
	Message     string
	Detail      any
	ShouldRetry bool
	Err         error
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
