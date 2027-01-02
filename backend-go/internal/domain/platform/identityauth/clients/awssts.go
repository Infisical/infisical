// Package clients holds the outbound calls the auth methods verify a credential with.
// Spec: backend/src/domains/platform/machine-identities/ce/clients.
package clients

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	"github.com/infisical/api/internal/platform/errutil"
)

// Shaped like a real region so sts.<region>.amazonaws.com can only be an STS endpoint, never
// e.g. sts.s3.amazonaws.com.
var awsRegionPattern = regexp.MustCompile(`^[a-z]+(-[a-z]+)+-\d+$`)

// Left to the HTTP client, which derives them from the body it sends.
var strippedSTSHeaders = map[string]bool{
	"content-length": true, "transfer-encoding": true, "connection": true, "keep-alive": true,
	"proxy-connection": true, "te": true, "trailer": true, "upgrade": true, "expect": true,
}

const (
	globalSTSHost          = "sts.amazonaws.com"
	globalSTSSigningRegion = "us-east-1"
)

// AWSSTS replays signed GetCallerIdentity requests to AWS STS.
type AWSSTS struct {
	HTTP *http.Client
}

type parsedSTSRequest struct {
	url     string
	headers map[string]string
	body    string
}

// Credential=<access-key-id>/<date>/<region>/<service>/aws4_request
func regionFromAuthorization(header string) string {
	for _, field := range strings.Split(header, " ") {
		if strings.HasPrefix(field, "Credential=") {
			if parts := strings.Split(field, "/"); len(parts) >= 3 {
				return parts[2]
			}
		}
	}
	return ""
}

// parseSignedGetCallerIdentity narrows the caller's input to the one request STS must answer: the
// input is replayed to STS and the answer is trusted.
func parseSignedGetCallerIdentity(req service.SignedSTSRequest) (*parsedSTSRequest, error) {
	rawHeaders, err := base64.StdEncoding.DecodeString(req.Headers)
	var decoded any
	if err != nil || json.Unmarshal(rawHeaders, &decoded) != nil {
		return nil, errutil.BadRequest("Signed STS request headers must be base64-encoded JSON")
	}
	headerMap, ok := decoded.(map[string]any)
	if !ok {
		return nil, errutil.BadRequest("Signed STS request headers must be a JSON object")
	}
	rawBody, _ := base64.StdEncoding.DecodeString(req.Body) //nolint:errcheck // undecodable input reads as an empty body, which the action check refuses
	body := string(rawBody)
	form, _ := url.ParseQuery(body) //nolint:errcheck // an unparsable body has no Action, which the check below refuses
	actions := form["Action"]
	if !strings.EqualFold(req.HTTPRequestMethod, http.MethodPost) || len(actions) != 1 || actions[0] != "GetCallerIdentity" {
		return nil, errutil.BadRequest("Signed STS request must be a POST of Action=GetCallerIdentity")
	}

	headers := map[string]string{}
	signedHost, hasHost := "", false
	for name, value := range headerMap {
		headerName := strings.ToLower(strings.TrimSpace(name))
		text, isString := value.(string)
		if headerName == "host" {
			if hasHost || !isString {
				return nil, errutil.BadRequest("Signed STS request has an invalid host header")
			}
			signedHost, hasHost = strings.ToLower(strings.TrimSpace(text)), true
			continue
		}
		if strippedSTSHeaders[headerName] {
			continue
		}
		// A second spelling of a name would let the value that is validated differ from the one sent.
		if _, seen := headers[headerName]; seen || !isString {
			return nil, errutil.BadRequest("Signed STS request has an invalid %s header", headerName)
		}
		headers[headerName] = text
	}

	region := regionFromAuthorization(headers["authorization"])
	if !awsRegionPattern.MatchString(region) {
		return nil, errutil.BadRequest("Invalid AWS region")
	}
	// SigV4 always signs Host, so the URL is built from the signed value; only the two names STS
	// answers on are allowed.
	regionalHost := "sts." + region + ".amazonaws.com"
	host := regionalHost
	switch {
	case !hasHost || signedHost == regionalHost:
	case signedHost == globalSTSHost && region == globalSTSSigningRegion:
		host = globalSTSHost
	default:
		return nil, errutil.BadRequest("Signed STS request has an invalid host header")
	}
	return &parsedSTSRequest{url: "https://" + host, headers: headers, body: body}, nil
}

type getCallerIdentityResponse struct {
	GetCallerIdentityResponse struct {
		GetCallerIdentityResult struct {
			Account string `json:"Account"`
			Arn     string `json:"Arn"`
			UserID  string `json:"UserId"`
		} `json:"GetCallerIdentityResult"`
	} `json:"GetCallerIdentityResponse"`
}

func (c *AWSSTS) GetCallerIdentity(ctx context.Context, req service.SignedSTSRequest) (models.AWSCaller, error) {
	parsed, err := parseSignedGetCallerIdentity(req)
	if err != nil {
		return models.AWSCaller{}, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, parsed.url, strings.NewReader(parsed.body))
	if err != nil {
		return models.AWSCaller{}, errutil.InternalServer("Failed to call AWS STS").WithErrf("AWSSTS.GetCallerIdentity: %w", err)
	}
	httpReq.Header.Set("Accept", "application/json")
	for name, value := range parsed.headers {
		httpReq.Header.Set(name, value)
	}
	res, err := c.HTTP.Do(httpReq)
	if err != nil {
		return models.AWSCaller{}, errutil.InternalServer("Failed to call AWS STS").WithErrf("AWSSTS.GetCallerIdentity: %w", err)
	}
	defer res.Body.Close() //nolint:errcheck // nothing to do about a failed close of a read body
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		return models.AWSCaller{}, errutil.InternalServer("Failed to call AWS STS").WithErrf("AWSSTS.GetCallerIdentity: %w", err)
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return models.AWSCaller{}, errutil.InternalServer("Failed to call AWS STS").
			WithErr(fmt.Errorf("AWSSTS.GetCallerIdentity: STS answered %d: %s", res.StatusCode, truncate(raw, 512)))
	}
	var parsedRes getCallerIdentityResponse
	if err := json.Unmarshal(raw, &parsedRes); err != nil {
		return models.AWSCaller{}, errutil.InternalServer("Failed to call AWS STS").WithErrf("AWSSTS.GetCallerIdentity: %w", err)
	}
	result := parsedRes.GetCallerIdentityResponse.GetCallerIdentityResult
	return models.AWSCaller{AccountID: result.Account, ARN: result.Arn, UserID: result.UserID}, nil
}

func truncate(raw []byte, limit int) string {
	if len(raw) > limit {
		return string(raw[:limit])
	}
	return string(raw)
}
