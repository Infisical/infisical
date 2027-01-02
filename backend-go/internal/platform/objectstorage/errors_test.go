package objectstorage_test

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"syscall"
	"testing"

	awshttp "github.com/aws/aws-sdk-go-v2/aws/transport/http"
	"github.com/aws/smithy-go"
	smithyhttp "github.com/aws/smithy-go/transport/http"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/objectstorage"
)

var call = objectstorage.Call{StorageType: objectstorage.StorageExternal, Bucket: "logs", Region: "us-east-1", Step: objectstorage.StepWrite}

func apiError(code string, fault smithy.ErrorFault) error {
	return &smithy.GenericAPIError{Code: code, Message: code, Fault: fault}
}

func httpError(status int, cause error) error {
	return &awshttp.ResponseError{
		ResponseError: &smithyhttp.ResponseError{
			Response: &smithyhttp.Response{Response: &http.Response{StatusCode: status}}, Err: cause,
		},
	}
}

func TestWrap_ClassifiesStorageFailures(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		reason objectstorage.Reason
		label  string
	}{
		{"throttled", apiError("SlowDown", smithy.FaultClient), objectstorage.ReasonTemporary, "SlowDown"},
		{"server fault", apiError("Whatever", smithy.FaultServer), objectstorage.ReasonTemporary, "Whatever"},
		{"503 without a code", httpError(503, errors.New("bad gateway")), objectstorage.ReasonTemporary, "HTTP 503"},
		{"429", httpError(429, apiError("Odd", smithy.FaultClient)), objectstorage.ReasonTemporary, "Odd"},
		{"unparsed 200", httpError(200, errors.New("unexpected EOF")), objectstorage.ReasonTemporary, "HTTP 200"},
		{"connection reset", &net.OpError{Op: "read", Err: syscall.ECONNRESET}, objectstorage.ReasonTemporary, "Error"},
		{"dns", &net.DNSError{Name: "s3", IsNotFound: true}, objectstorage.ReasonTemporary, "Error"},
		{"bad key", apiError("InvalidAccessKeyId", smithy.FaultClient), objectstorage.ReasonCredentialsInvalid, "InvalidAccessKeyId"},
		{"expired", apiError("ExpiredToken", smithy.FaultClient), objectstorage.ReasonCredentialsInvalid, "ExpiredToken"},
		{"denied", httpError(403, apiError("AccessDenied", smithy.FaultClient)), objectstorage.ReasonAccessDenied, "AccessDenied"},
		{"no bucket", apiError("NoSuchBucket", smithy.FaultClient), objectstorage.ReasonBucketNotFound, "NoSuchBucket"},
		{"wrong region", apiError("PermanentRedirect", smithy.FaultClient), objectstorage.ReasonBucketNotFound, "PermanentRedirect"},
		{"refused", apiError("InvalidRequest", smithy.FaultClient), objectstorage.ReasonRejected, "InvalidRequest"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var wrapped *objectstorage.Error
			require.ErrorAs(t, objectstorage.Wrap(fmt.Errorf("operation error S3: %w", tc.err), call), &wrapped)
			assert.Equal(t, tc.reason, wrapped.Reason)
			assert.Equal(t, tc.label, wrapped.AWSErrorCode)
			assert.Equal(t, "logs", wrapped.Bucket)
			assert.Equal(t, "us-east-1", wrapped.Region)
			assert.Equal(t, objectstorage.StepWrite, wrapped.Step)
			assert.Equal(t, tc.reason == objectstorage.ReasonTemporary, objectstorage.IsTemporary(tc.err))
		})
	}
}

func TestWrap_KeepsHTTPStatusAndMessage(t *testing.T) {
	var wrapped *objectstorage.Error
	require.ErrorAs(t, objectstorage.Wrap(httpError(403, apiError("AccessDenied", smithy.FaultClient)), call), &wrapped)
	assert.Equal(t, 403, wrapped.HTTPStatus)
	assert.Equal(t, "Object storage failed [reason=access-denied] [storageType=external]", wrapped.Error())
}

func TestWrap_LeavesNonStorageErrorsAlone(t *testing.T) {
	bug := errors.New("nil map")
	assert.Same(t, bug, objectstorage.Wrap(bug, call))
	assert.NoError(t, objectstorage.Wrap(nil, call))
	assert.False(t, objectstorage.IsTemporary(bug))
}

func TestWrap_MissingCredentialsAreInvalidCredentials(t *testing.T) {
	var wrapped *objectstorage.Error
	err := objectstorage.Wrap(fmt.Errorf("load: %w", objectstorage.ErrNoCredentials),
		objectstorage.Call{StorageType: objectstorage.StorageDefault, Bucket: "logs", Region: "us-east-1"})
	require.ErrorAs(t, err, &wrapped)
	assert.Equal(t, objectstorage.ReasonCredentialsInvalid, wrapped.Reason)
	assert.Equal(t, objectstorage.StorageDefault, wrapped.StorageType)
}

func TestWrap_KeepsAnExistingStorageError(t *testing.T) {
	existing := &objectstorage.Error{Reason: objectstorage.ReasonUnconfigured, StorageType: objectstorage.StorageDefault}
	assert.Same(t, error(existing), objectstorage.Wrap(existing, call))
}
