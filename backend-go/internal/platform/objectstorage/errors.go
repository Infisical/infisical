package objectstorage

import (
	"context"
	"errors"
	"fmt"
	"net"
	"syscall"

	awshttp "github.com/aws/aws-sdk-go-v2/aws/transport/http"
	"github.com/aws/smithy-go"
)

// StorageType says whose bucket a file is in.
type StorageType string

const (
	// StorageDefault is the bucket the instance is configured with.
	StorageDefault StorageType = "default"
	// StorageExternal is a customer's own bucket, reached through an app connection.
	StorageExternal StorageType = "external"
)

// Reason classifies a storage failure by what the person seeing it can do about it.
type Reason string

const (
	ReasonTemporary          Reason = "temporary"
	ReasonCredentialsInvalid Reason = "credentials-invalid"
	ReasonAccessDenied       Reason = "access-denied"
	ReasonBucketNotFound     Reason = "bucket-not-found"
	ReasonRejected           Reason = "rejected"
	ReasonConnectionInvalid  Reason = "connection-invalid"
	ReasonUnconfigured       Reason = "unconfigured"
)

// Step is the part of a storage check that failed.
type Step string

const (
	StepList  Step = "list"
	StepWrite Step = "write"
)

// Error is a failed storage call. Callers turn Reason and the details into their own message.
type Error struct {
	Reason      Reason
	StorageType StorageType

	Bucket string
	Region string
	// AWSErrorCode is the S3 error code, or "HTTP <status>" when S3 sent none.
	AWSErrorCode string
	// HTTPStatus is zero when no response arrived.
	HTTPStatus          int
	ConnectionName      string
	ConnectionApp       string
	IsConnectionMissing bool
	Step                Step
	Cause               string
}

func (e *Error) Error() string {
	return fmt.Sprintf("Object storage failed [reason=%s] [storageType=%s]", e.Reason, e.StorageType)
}

var (
	temporaryCodes = map[string]bool{
		"SlowDown": true, "InternalError": true, "ServiceUnavailable": true, "RequestTimeout": true,
		"Throttling": true, "ThrottlingException": true, "TooManyRequestsException": true,
		"RequestLimitExceeded": true, "TimeoutError": true, "AbortError": true,
	}
	credentialCodes = map[string]bool{
		"InvalidAccessKeyId": true, "SignatureDoesNotMatch": true, "ExpiredToken": true, "InvalidToken": true,
	}
	accessCodes   = map[string]bool{"AccessDenied": true, "AllAccessDisabled": true}
	locationCodes = map[string]bool{
		"NoSuchBucket": true, "PermanentRedirect": true, "AuthorizationHeaderMalformed": true,
		"IllegalLocationConstraintException": true,
	}
)

// awsFailure is what the classification needs from an SDK error.
type awsFailure struct {
	code        string
	message     string
	serverFault bool
	status      int
	network     bool
	fromStorage bool
}

func inspect(err error) awsFailure {
	var failure awsFailure
	var apiErr smithy.APIError
	if errors.As(err, &apiErr) {
		failure.fromStorage = true
		failure.code = apiErr.ErrorCode()
		failure.message = apiErr.ErrorMessage()
		failure.serverFault = apiErr.ErrorFault() == smithy.FaultServer
	}
	var response *awshttp.ResponseError
	if errors.As(err, &response) {
		failure.fromStorage = true
		failure.status = response.HTTPStatusCode()
	}
	var netErr net.Error
	var dnsErr *net.DNSError
	switch {
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &netErr) && netErr.Timeout():
		failure.fromStorage, failure.network = true, true
		if failure.code == "" {
			failure.code = "TimeoutError"
		}
	case errors.As(err, &dnsErr),
		errors.Is(err, syscall.ECONNREFUSED), errors.Is(err, syscall.ECONNRESET),
		errors.Is(err, syscall.ETIMEDOUT), errors.Is(err, syscall.EPIPE):
		failure.fromStorage, failure.network = true, true
	}
	return failure
}

// IsTemporary reports a storage failure that a retry may get past: a server fault, a 5xx or 429,
// a reply below 400 the SDK could not parse, throttling, or a network failure.
func IsTemporary(err error) bool {
	if err == nil {
		return false
	}
	failure := inspect(err)
	unparsedReply := failure.code == "" && failure.status != 0 && failure.status < 400
	return failure.serverFault || failure.status >= 500 || failure.status == 429 || unparsedReply ||
		temporaryCodes[failure.code] || failure.network
}

func reasonFor(err error, code string) Reason {
	switch {
	case IsTemporary(err):
		return ReasonTemporary
	case credentialCodes[code]:
		return ReasonCredentialsInvalid
	case accessCodes[code]:
		return ReasonAccessDenied
	case locationCodes[code]:
		return ReasonBucketNotFound
	}
	return ReasonRejected
}

// ErrNoCredentials is returned by a bucket client when the default credential chain finds nothing.
var ErrNoCredentials = errors.New("objectstorage: no AWS credentials found")

// Call says which bucket a failed call was made against.
type Call struct {
	StorageType StorageType
	Bucket      string
	Region      string
	Step        Step
}

// Wrap turns an error from the S3 client into an *Error. An error that did not come from storage
// (a bug, a cancelled request) is returned unchanged, and so is one that is already an *Error.
func Wrap(err error, call Call) error {
	var existing *Error
	if err == nil || errors.As(err, &existing) {
		return err
	}
	wrapped := &Error{StorageType: call.StorageType, Bucket: call.Bucket, Region: call.Region, Step: call.Step}
	if errors.Is(err, ErrNoCredentials) {
		wrapped.Reason, wrapped.AWSErrorCode = ReasonCredentialsInvalid, "CredentialsProviderError"
		return wrapped
	}
	failure := inspect(err)
	if !failure.fromStorage {
		return err
	}
	wrapped.Reason, wrapped.HTTPStatus = reasonFor(err, failure.code), failure.status
	switch {
	case failure.code != "":
		wrapped.AWSErrorCode = failure.code
	case failure.status != 0:
		wrapped.AWSErrorCode = fmt.Sprintf("HTTP %d", failure.status)
	default:
		wrapped.AWSErrorCode = "Error"
	}
	return wrapped
}
