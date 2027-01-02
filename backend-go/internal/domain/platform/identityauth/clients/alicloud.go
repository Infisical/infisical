package clients

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	aliCloudSTSEndpoint      = "https://sts.aliyuncs.com"
	maxAliCloudResponseBytes = 1 << 20
)

// Provider error bodies can echo caller input, so only values shaped like a provider's own error
// codes and request IDs are logged.
var loggableIdentifier = regexp.MustCompile(`^[A-Za-z0-9._:/-]{1,128}$`)

func toLoggableIdentifier(value any) string {
	if s, ok := value.(string); ok && loggableIdentifier.MatchString(s) {
		return s
	}
	return ""
}

// AliCloudSTS replays a caller's signed GetCallerIdentity request against Alibaba Cloud STS.
type AliCloudSTS struct {
	HTTP   *http.Client
	Logger *slog.Logger
}

func (c *AliCloudSTS) GetCallerIdentity(ctx context.Context, identityID string, signed *service.AliCloudSignedRequest) (models.AliCloudCaller, error) {
	// Named one by one so nothing but the signed parameters reaches STS.
	params := url.Values{}
	params.Set("Action", signed.Action)
	params.Set("Format", signed.Format)
	params.Set("Version", signed.Version)
	params.Set("AccessKeyId", signed.AccessKeyID)
	params.Set("SignatureMethod", signed.SignatureMethod)
	params.Set("Timestamp", signed.Timestamp)
	params.Set("SignatureVersion", signed.SignatureVersion)
	params.Set("SignatureNonce", signed.SignatureNonce)
	params.Set("Signature", signed.Signature)

	fail := func(status int, body map[string]any, err error) (models.AliCloudCaller, error) { //nolint:unparam // every caller returns its result directly
		c.Logger.ErrorContext(ctx, "AliCloudIdentityLogin: Failed to authenticate with Alibaba Cloud",
			slog.String("identityId", identityID), slog.Int("status", status),
			slog.Any("aliCloudErrorCode", toLoggableIdentifier(body["Code"])), slog.Any("aliCloudRequestId", toLoggableIdentifier(body["RequestId"])))
		apiErr := errutil.InternalServer("Failed to authenticate with Alibaba Cloud")
		if err != nil {
			apiErr = apiErr.WithErrf("clients.AliCloudSTS.GetCallerIdentity(identityID=%s): %w", identityID, err)
		}
		return models.AliCloudCaller{}, apiErr
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, aliCloudSTSEndpoint+"?"+params.Encode(), http.NoBody)
	if err != nil {
		return fail(0, nil, err)
	}
	res, err := c.HTTP.Do(req)
	if err != nil {
		return fail(0, nil, err)
	}
	defer res.Body.Close() //nolint:errcheck // nothing to do about a failed close

	var body map[string]any
	decodeErr := json.NewDecoder(io.LimitReader(res.Body, maxAliCloudResponseBytes)).Decode(&body)
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fail(res.StatusCode, body, nil)
	}
	if decodeErr != nil {
		return fail(res.StatusCode, nil, decodeErr)
	}
	arn, _ := body["Arn"].(string) //nolint:errcheck // a missing or mistyped value reads as empty
	return models.AliCloudCaller{ARN: arn}, nil
}
