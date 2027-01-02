package registry

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"

	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

type ResponseError struct {
	Status int
}

func (e *ResponseError) Error() string {
	return fmt.Sprintf("Request failed with status code %d", e.Status)
}

func ResponseStatus(err error) int {
	var status *ResponseError
	if errors.As(err, &status) {
		return status.Status
	}
	return 0
}

func REST(ctx context.Context, deps *Deps, method, endpoint string, headers http.Header, body io.Reader, result any) (http.Header, error) {
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return nil, err
	}
	req.Header = headers.Clone()
	res, err := deps.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return res.Header, &ResponseError{Status: res.StatusCode}
	}
	if result == nil {
		return res.Header, nil
	}
	return res.Header, json.NewDecoder(res.Body).Decode(result)
}

func RESTError(err error, prefix, fallback string) error {
	if errors.Is(err, egress.ErrBlocked) {
		return errutil.BadRequest("Local IPs not allowed as URL")
	}
	if ResponseStatus(err) != 0 {
		return errutil.BadRequest("%s: %s", prefix, err)
	}
	var transport *url.Error
	if errors.As(err, &transport) {
		return errutil.BadRequest("%s: Network Error", prefix)
	}
	return errutil.BadRequest("%s", fallback)
}
