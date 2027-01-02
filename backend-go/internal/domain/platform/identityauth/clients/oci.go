package clients

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/url"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	"github.com/infisical/api/internal/platform/errutil"
)

const maxOCIResponseBytes = 1 << 20

// OCIIdentity replays a caller's signed GetUser request against OCI Identity. The service has
// already checked that the host is an OCI Identity endpoint.
type OCIIdentity struct {
	HTTP   *http.Client
	Logger *slog.Logger
}

func (c *OCIIdentity) GetUser(ctx context.Context, identityID, userOCID string, headers service.OCISignedHeaders) (models.OCICaller, error) {
	fail := func(status int, code any, requestID string, err error) (models.OCICaller, error) { //nolint:unparam // every caller returns its result directly
		c.Logger.ErrorContext(ctx, "OciIdentityLogin: Failed to authenticate with Oracle Cloud",
			slog.String("identityId", identityID), slog.Int("status", status),
			slog.Any("ociErrorCode", toLoggableIdentifier(code)), slog.Any("ociRequestId", toLoggableIdentifier(requestID)))
		apiErr := errutil.InternalServer("Failed to authenticate with Oracle Cloud")
		if err != nil {
			apiErr = apiErr.WithErrf("clients.OCIIdentity.GetUser(identityID=%s): %w", identityID, err)
		}
		return models.OCICaller{}, apiErr
	}

	// The signature covers the path exactly as the caller wrote it, so the OCID is not re-escaped.
	target, err := url.Parse("https://" + headers.Host + "/20160918/users/" + userOCID)
	if err != nil {
		return fail(0, nil, "", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), http.NoBody)
	if err != nil {
		return fail(0, nil, "", err)
	}
	req.Header.Set("Authorization", headers.Authorization)
	if headers.XDate != nil {
		req.Header.Set("x-date", *headers.XDate)
	}
	if headers.Date != nil {
		req.Header.Set("Date", *headers.Date)
	}
	res, err := c.HTTP.Do(req)
	if err != nil {
		return fail(0, nil, "", err)
	}
	defer res.Body.Close() //nolint:errcheck // nothing to do about a failed close

	var body struct {
		Code          any    `json:"code"`
		CompartmentID string `json:"compartmentId"`
		Name          string `json:"name"`
	}
	decodeErr := json.NewDecoder(io.LimitReader(res.Body, maxOCIResponseBytes)).Decode(&body)
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fail(res.StatusCode, body.Code, res.Header.Get("opc-request-id"), nil)
	}
	if decodeErr != nil {
		return fail(res.StatusCode, nil, "", decodeErr)
	}
	return models.OCICaller{CompartmentID: body.CompartmentID, Name: body.Name}, nil
}
