package azureauth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"

	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/errutil"
)

type responseError struct {
	Status      int
	Description string
}

func (e *responseError) Error() string {
	return fmt.Sprintf("Request failed with status code %d", e.Status)
}

func ErrorDetail(err error) string {
	var response *responseError
	if errors.As(err, &response) {
		if response.Description != "" {
			return response.Description
		}
		return response.Error()
	}
	var domain *errutil.Error
	if errors.As(err, &domain) {
		return domain.Message
	}
	return "Network Error"
}

func Status(err error) int {
	var response *responseError
	if errors.As(err, &response) {
		return response.Status
	}
	return 0
}

func Get(ctx context.Context, deps *registry.Deps, endpoint, authorization string, out any) error {
	return request(ctx, deps, http.MethodGet, endpoint, http.Header{"Authorization": {authorization}, "Accept": {"application/json"}}, nil, out)
}

func request(ctx context.Context, deps *registry.Deps, method, endpoint string, headers http.Header, body io.Reader, out any) error {
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return err
	}
	req.Header = headers
	client := *deps.HTTPClient
	client.CheckRedirect = func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close() //nolint:errcheck // The response body is read-only.
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		var data struct {
			Description string          `json:"error_description"`
			Message     string          `json:"message"`
			Error       json.RawMessage `json:"error"`
		}
		if err := json.NewDecoder(res.Body).Decode(&data); err != nil {
			return &responseError{Status: res.StatusCode}
		}
		if data.Description == "" {
			data.Description = data.Message
			var upstream struct {
				Message string `json:"message"`
			}
			if json.Unmarshal(data.Error, &upstream) == nil && upstream.Message != "" {
				data.Description = upstream.Message
			}
		}
		return &responseError{Status: res.StatusCode, Description: data.Description}
	}
	if out == nil {
		return nil
	}
	return json.NewDecoder(res.Body).Decode(out)
}
