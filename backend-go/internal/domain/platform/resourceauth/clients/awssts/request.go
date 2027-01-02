// Package awssts replays a caller's signed STS GetCallerIdentity request and
// reports who signed it (clients/aws-sts and lib/credential-checks/aws).
package awssts

import (
	"encoding/base64"
	"encoding/json"
	"net/url"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// SignedRequest is the request an AWS SDK signed and the caller forwards:
// the method, and the body and headers base64-encoded.
type SignedRequest struct {
	HTTPRequestMethod string
	RequestBody       string
	RequestHeaders    string
}

// parsedRequest is the one request STS must answer, narrowed from the caller's input.
type parsedRequest struct {
	url     string
	headers map[string]string
	body    string
}

const (
	globalStsHost          = "sts.amazonaws.com"
	globalStsSigningRegion = "us-east-1"
)

// Shaped like a real region so sts.<region>.amazonaws.com can only be an STS
// endpoint, never e.g. sts.s3.amazonaws.com.
var validRegionPattern = regexp.MustCompile(`^[a-z]+(-[a-z]+)+-\d+$`)

func isValidAwsRegion(region string) bool {
	return region != "" && len(region) <= 20 && validRegionPattern.MatchString(region)
}

// strippedHeaders are left to the HTTP client, which derives them from the
// body it sends; forwarding them would let the caller leave bytes on a pooled
// connection that the next request on it would pick up.
var strippedHeaders = map[string]bool{
	"content-length": true, "transfer-encoding": true, "connection": true, "keep-alive": true,
	"proxy-connection": true, "te": true, "trailer": true, "upgrade": true, "expect": true,
}

// regionFromAuthorization reads Credential=<access-key-id>/<date>/<region>/<service>/aws4_request.
func regionFromAuthorization(authorization string) string {
	for _, field := range strings.Split(authorization, " ") {
		if strings.HasPrefix(field, "Credential=") {
			if parts := strings.Split(field, "/"); len(parts) >= 3 {
				return parts[2]
			}
			return ""
		}
	}
	return ""
}

// parseSignedRequest narrows the caller's input to a POST of
// Action=GetCallerIdentity to an STS endpoint. The input is replayed to STS
// and the answer trusted, so anything else is refused with a 400 message.
func parseSignedRequest(in SignedRequest) (*parsedRequest, error) {
	// Node's base64 decoder ignores padding and stray characters; the SDKs send standard padded base64.
	rawHeaders, err := decodeBase64(in.RequestHeaders)
	var headerValues map[string]any
	if err != nil || json.Unmarshal(rawHeaders, &headerValues) != nil {
		var notAnObject any
		if err == nil && json.Unmarshal(rawHeaders, &notAnObject) == nil {
			return nil, errutil.BadRequest("Signed STS request headers must be a JSON object")
		}
		return nil, errutil.BadRequest("Signed STS request headers must be base64-encoded JSON")
	}
	if headerValues == nil {
		return nil, errutil.BadRequest("Signed STS request headers must be a JSON object")
	}

	rawBody, err := decodeBase64(in.RequestBody)
	if err != nil {
		rawBody = nil
	}
	body := string(rawBody)
	// A body that does not parse as a form has no Action and is refused just below.
	form, err := url.ParseQuery(body)
	if err != nil {
		form = url.Values{}
	}
	actions := form["Action"]
	if !strings.EqualFold(in.HTTPRequestMethod, "POST") || len(actions) != 1 || actions[0] != "GetCallerIdentity" {
		return nil, errutil.BadRequest("Signed STS request must be a POST of Action=GetCallerIdentity")
	}

	headers := map[string]string{}
	signedHost, hasHost := "", false
	for name, value := range headerValues {
		// The HTTP client trims names too, so " Host " would otherwise slip past the checks below and still be sent.
		headerName := strings.ToLower(strings.TrimSpace(name))
		text, isString := value.(string)
		if headerName == "host" {
			if hasHost || !isString {
				return nil, errutil.BadRequest("Signed STS request has an invalid host header")
			}
			signedHost, hasHost = strings.ToLower(strings.TrimSpace(text)), true
			continue
		}
		if strippedHeaders[headerName] {
			continue
		}
		// A second spelling of a name would let the value that is validated differ from the one that is sent.
		if _, dup := headers[headerName]; dup || !isString {
			return nil, errutil.BadRequest("Signed STS request has an invalid %s header", headerName)
		}
		headers[headerName] = text
	}

	region := regionFromAuthorization(headers["authorization"])
	if !isValidAwsRegion(region) {
		return nil, errutil.BadRequest("Invalid AWS region")
	}

	// SigV4 always signs Host, so the URL is built from the signed value; only the two names STS answers on are allowed.
	regionalHost := "sts." + region + ".amazonaws.com"
	var stsHost string
	switch {
	case !hasHost || signedHost == regionalHost:
		stsHost = regionalHost
	case signedHost == globalStsHost && region == globalStsSigningRegion:
		stsHost = globalStsHost
	default:
		return nil, errutil.BadRequest("Signed STS request has an invalid host header")
	}
	return &parsedRequest{url: "https://" + stsHost, headers: headers, body: body}, nil
}

func decodeBase64(s string) ([]byte, error) {
	s = strings.TrimRight(strings.TrimSpace(s), "=")
	if strings.ContainsAny(s, "-_") {
		return base64.RawURLEncoding.DecodeString(s)
	}
	return base64.RawStdEncoding.DecodeString(s)
}
