package server

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
)

type rewriteTransport struct{ target *url.URL }

func (t rewriteTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	req.URL.Scheme, req.URL.Host = t.target.Scheme, t.target.Host
	return http.DefaultTransport.RoundTrip(req)
}

func TestRotationAWSIAM_CallsTheIAMQueryAPI(t *testing.T) {
	var forms []url.Values
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		form, _ := url.ParseQuery(string(body))
		forms = append(forms, form)
		require.True(t, strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256"))
		switch form.Get("Action") {
		case "ListAccessKeys":
			_, _ = io.WriteString(w, `<ListAccessKeysResponse><ListAccessKeysResult><AccessKeyMetadata><member><AccessKeyId>AK1</AccessKeyId><CreateDate>2024-01-02T03:04:05Z</CreateDate></member></AccessKeyMetadata></ListAccessKeysResult></ListAccessKeysResponse>`)
		case "CreateAccessKey":
			_, _ = io.WriteString(w, `<CreateAccessKeyResponse><CreateAccessKeyResult><AccessKey><AccessKeyId>AK2</AccessKeyId><SecretAccessKey>generated</SecretAccessKey></AccessKey></CreateAccessKeyResult></CreateAccessKeyResponse>`)
		default:
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `<ErrorResponse><Error><Code>AccessDenied</Code><Message>not allowed</Message></Error></ErrorResponse>`)
		}
	}))
	defer server.Close()
	target, _ := url.Parse(server.URL)
	connection := &appconnmodels.Revealed{Credentials: appconnmodels.Credentials{"accessKeyId": "id", "secretAccessKey": "key"}}
	connection.Method = "access-key"
	iam := &rotationAWSIAM{deps: &registry.Deps{HTTPClient: &http.Client{Transport: rewriteTransport{target}}}, connection: connection, region: awsDefaultRegion}

	keys, err := iam.ListAccessKeys(t.Context(), "svc")
	require.NoError(t, err)
	require.Len(t, keys, 1)
	require.Equal(t, "AK1", keys[0].ID)
	require.Equal(t, 2024, keys[0].CreatedAt.Year())

	created, err := iam.CreateAccessKey(t.Context(), "svc")
	require.NoError(t, err)
	require.Equal(t, "AK2", created.AccessKeyID)
	require.Equal(t, "generated", created.SecretAccessKey)

	require.EqualError(t, iam.DeleteAccessKey(t.Context(), "svc", "AK1"), "not allowed")
	require.Equal(t, "svc", forms[0].Get("UserName"))
	require.Equal(t, "AK1", forms[2].Get("AccessKeyId"))
}
