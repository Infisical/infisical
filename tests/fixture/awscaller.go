package fixture

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fakes/aws"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

// AWSAccessKeyID invents a credential the AWS fake derives a secret and an account for.
func AWSAccessKeyID() string { return "AKIA" + strings.ToUpper(id.Nonce()) }

// SignedCallerIdentity is what a workload's SDK sends: an sts:GetCallerIdentity request SigV4-signed for
// us-east-1, as base64 JSON headers and a base64 body.
func SignedCallerIdentity(tt *testing.T, akid, host string) api.LoginWithAwsAuthJSONRequestBody {
	tt.Helper()
	const body = "Action=GetCallerIdentity&Version=2011-06-15"
	const contentType = "application/x-www-form-urlencoded"
	now := time.Now().UTC()
	amzDate, day := now.Format("20060102T150405Z"), now.Format("20060102")

	payload := sha256.Sum256([]byte(body))
	canonical := strings.Join([]string{
		http.MethodPost, "/", "",
		"content-type:" + contentType + "\nhost:" + host + "\nx-amz-date:" + amzDate + "\n",
		"content-type;host;x-amz-date",
		hex.EncodeToString(payload[:]),
	}, "\n")
	scope := day + "/us-east-1/sts/aws4_request"
	canonicalHash := sha256.Sum256([]byte(canonical))
	toSign := strings.Join([]string{"AWS4-HMAC-SHA256", amzDate, scope, hex.EncodeToString(canonicalHash[:])}, "\n")
	key := hmacSHA256([]byte("AWS4"+aws.SecretAccessKey(akid)), day)
	key = hmacSHA256(key, "us-east-1")
	key = hmacSHA256(key, "sts")
	key = hmacSHA256(key, "aws4_request")
	signature := hex.EncodeToString(hmacSHA256(key, toSign))

	headers, err := json.Marshal(map[string]string{
		"Host":         host,
		"Content-Type": contentType,
		"X-Amz-Date":   amzDate,
		"Accept":       "application/json",
		"Authorization": "AWS4-HMAC-SHA256 Credential=" + akid + "/" + scope +
			", SignedHeaders=content-type;host;x-amz-date, Signature=" + signature,
	})
	require.NoError(tt, err)
	return api.LoginWithAwsAuthJSONRequestBody{
		IamHttpRequestMethod: new(http.MethodPost),
		IamRequestBody:       base64.StdEncoding.EncodeToString([]byte(body)),
		IamRequestHeaders:    base64.StdEncoding.EncodeToString(headers),
	}
}

func hmacSHA256(key []byte, data string) []byte {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(data))
	return m.Sum(nil)
}
