// Package awspca talks to AWS Private CA for external CAs of type aws-pca.
package awspca

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"slices"
	"syscall"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	awshttp "github.com/aws/aws-sdk-go-v2/aws/transport/http"
	"github.com/aws/aws-sdk-go-v2/service/acmpca"
	"github.com/aws/aws-sdk-go-v2/service/acmpca/types"
	"github.com/aws/smithy-go"

	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// ConfigFunc builds the AWS SDK config for a connection in a region (assuming its role when it has one).
type ConfigFunc func(ctx context.Context, conn *appconnmodels.Revealed, region string) (aws.Config, error)

// Checker verifies a Private CA before an external CA is saved against it.
type Checker struct {
	Config ConfigFunc
	Logger *slog.Logger
	// FIPS sends requests to the FIPS endpoints.
	FIPS bool
}

var throttlingCodes = []string{"Throttling", "ThrottlingException", "ThrottledException", "TooManyRequestsException",
	"RequestLimitExceeded", "RequestThrottled", "RequestThrottledException", "PriorRequestNotComplete"}

var timeoutCodes = []string{"TimeoutError", "RequestTimeout", "RequestTimeoutException"}

var refusedCredentialCodes = []string{"AccessDenied", "AccessDeniedException", "UnrecognizedClientException",
	"InvalidClientTokenId", "ExpiredToken", "ExpiredTokenException", "NotAuthorized", "SignatureDoesNotMatch"}

// AssertActive refuses a CA that AWS cannot find, that the connection may not describe, or that is not ACTIVE.
// A problem with the caller's configuration is a 400; throttling, timeouts, network failures and AWS-side
// faults are a 500 so the caller retries (assertPrivateCaActiveForSetup in TS).
func (c Checker) AssertActive(ctx context.Context, conn *appconnmodels.Revealed, arn, region string) error {
	withRole := *conn
	withRole.ProjectType = "cert-manager"
	service := "AWS STS"
	cfg, err := c.Config(ctx, &withRole, region)
	var out *acmpca.DescribeCertificateAuthorityOutput
	if err == nil {
		service = "AWS Private CA"
		out, err = c.client(&cfg).DescribeCertificateAuthority(ctx, &acmpca.DescribeCertificateAuthorityInput{
			CertificateAuthorityArn: aws.String(arn),
		})
	}
	if err != nil {
		var known *errutil.Error
		if errors.As(err, &known) {
			return known
		}
		c.Logger.WarnContext(ctx, "AWS Private CA setup check failed", slog.String("region", region), slog.String("certificateAuthorityArn", arn), slog.Any("error", err))
		return setupError(service, arn, region, err)
	}
	status := types.CertificateAuthorityStatus("")
	if out.CertificateAuthority != nil {
		status = out.CertificateAuthority.Status
	}
	if status != types.CertificateAuthorityStatusActive {
		shown := string(status)
		if shown == "" {
			shown = "unknown"
		}
		return errutil.BadRequest("AWS Private CA '%s' is not ACTIVE (current status: %s)", arn, shown)
	}
	return nil
}

func (c Checker) client(cfg *aws.Config) *acmpca.Client {
	return acmpca.NewFromConfig(*cfg, func(o *acmpca.Options) {
		if c.FIPS {
			o.EndpointOptions.UseFIPSEndpoint = aws.FIPSEndpointStateEnabled
		}
	})
}

func setupError(service, arn, region string, err error) error {
	var signing *v4.SigningError
	if errors.As(err, &signing) {
		return errutil.BadRequest("Infisical could not load its own AWS credentials to assume the AWS connection's role. Ask your instance administrator to check the AWS credentials Infisical runs with (INF_APP_CONNECTION_AWS_ACCESS_KEY_ID and INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY, or its AWS role or session) and set or refresh them, then try again.")
	}
	if code := networkCode(err); code != "" {
		return errutil.InternalServer("Infisical could not reach %s (%s). This is usually temporary. Try again shortly, and if it keeps failing, ask your instance administrator to check that Infisical can reach AWS, and the connection's STS endpoint if it sets one.", service, code).WithShownMessage()
	}
	name := errorName(err)
	if isTransient(err, name) {
		return errutil.InternalServer("%s did not answer Infisical's check (%s). This is a temporary problem on AWS's side, not your configuration. Try again shortly.", service, name).WithShownMessage()
	}
	if name == "ResourceNotFoundException" {
		return errutil.BadRequest("AWS Private CA has no certificate authority '%s' in region '%s'. Check the ARN and the region.", arn, region)
	}
	if slices.Contains(refusedCredentialCodes, name) {
		return errutil.BadRequest("AWS refused the AWS connection's credentials while checking certificate authority '%s' (%s). Check that the credentials are valid, that Infisical can assume the connection's role, and that it can call acm-pca:DescribeCertificateAuthority in region '%s'.", arn, name, region)
	}
	return errutil.BadRequest("Could not check certificate authority '%s' with AWS Private CA in region '%s' (%s). Check the ARN, the region and the AWS connection, then try again.", arn, region, name)
}

// errorName is the AWS error code, as the JS SDK's error.name.
func errorName(err error) string {
	var api smithy.APIError
	if errors.As(err, &api) {
		return api.ErrorCode()
	}
	var timeout interface{ Timeout() bool }
	if errors.As(err, &timeout) && timeout.Timeout() || errors.Is(err, context.DeadlineExceeded) {
		return "TimeoutError"
	}
	return "Error"
}

func isTransient(err error, name string) bool {
	var api smithy.APIError
	if errors.As(err, &api) && api.ErrorFault() == smithy.FaultServer {
		return true
	}
	var res *awshttp.ResponseError
	if errors.As(err, &res) && (res.HTTPStatusCode() >= 500 || res.HTTPStatusCode() == 429) {
		return true
	}
	return slices.Contains(throttlingCodes, name) || slices.Contains(timeoutCodes, name)
}

// networkCode names a failure to reach AWS like Node does (ECONNREFUSED, ...). A host that does not resolve
// is permanent (a FIPS endpoint in a region without one) and is not a network failure here.
func networkCode(err error) string {
	var dns *net.DNSError
	if errors.As(err, &dns) {
		if dns.IsTemporary {
			return "EAI_AGAIN"
		}
		return ""
	}
	for _, known := range []struct {
		errno syscall.Errno
		code  string
	}{
		{syscall.ECONNRESET, "ECONNRESET"}, {syscall.ECONNREFUSED, "ECONNREFUSED"}, {syscall.EPIPE, "EPIPE"},
		{syscall.ETIMEDOUT, "ETIMEDOUT"}, {syscall.EHOSTUNREACH, "EHOSTUNREACH"}, {syscall.ENETUNREACH, "ENETUNREACH"},
	} {
		if errors.Is(err, known.errno) {
			return known.code
		}
	}
	return ""
}
