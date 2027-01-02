// Package clients reaches AWS STS for the instance's own identity.
package clients

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/sts"

	"github.com/infisical/api/internal/domain/platform/instancedeployment/service"
)

const (
	detectionTimeout = 10 * time.Second
	// GetCallerIdentity usually answers in well under a second. This is short enough that both attempts fit
	// inside detectionTimeout, so a slow STS still gets its retry before the overall cap ends the check.
	stsRequestTimeout = 5 * time.Second
	stsMaxAttempts    = 2
)

// STS reads the caller account with GetCallerIdentity. It uses the SDK's own transport rather than an
// egress policy client: the endpoints are AWS's, and the default credential chain must reach the
// link-local instance metadata service.
type STS struct {
	logger      *slog.Logger
	fipsEnabled func() bool
}

func NewSTS(logger *slog.Logger, fipsEnabled func() bool) *STS {
	return &STS{logger: logger, fipsEnabled: fipsEnabled}
}

// stsEndpoint picks the region and whether to use its FIPS endpoint. In FIPS mode, STS has FIPS endpoints
// only in US (including GovCloud) and Canadian regions. Other commercial regions use us-east-1's, since the
// account ID is the same from any region in the partition. China is its own partition with no FIPS STS.
func stsEndpoint(region string, fipsEnabled bool) (string, bool) {
	if region == "" {
		region = "us-east-1"
	}
	switch {
	case !fipsEnabled, strings.HasPrefix(region, "cn-"):
		return region, false
	case strings.HasPrefix(region, "us-"), strings.HasPrefix(region, "ca-"):
		return region, true
	default:
		return "us-east-1", true
	}
}

func envRegion() string {
	if region := os.Getenv("AWS_REGION"); region != "" {
		return region
	}
	return os.Getenv("AWS_DEFAULT_REGION")
}

func (c *STS) LookupAccount(ctx context.Context, creds *service.AwsCredentials) service.AwsAccountLookup {
	ctx, cancel := context.WithTimeout(ctx, detectionTimeout)
	defer cancel()

	region, useFips := stsEndpoint(envRegion(), c.fipsEnabled())
	options := []func(*config.LoadOptions) error{
		config.WithRegion(region),
		config.WithRetryMaxAttempts(stsMaxAttempts),
		config.WithHTTPClient(&http.Client{Timeout: stsRequestTimeout}),
	}
	if useFips {
		options = append(options, config.WithUseFIPSEndpoint(aws.FIPSEndpointStateEnabled))
	}
	if creds != nil {
		options = append(options, config.WithCredentialsProvider(
			credentials.NewStaticCredentialsProvider(creds.AccessKeyID, creds.SecretAccessKey, "")))
	}
	cfg, err := config.LoadDefaultConfig(ctx, options...)
	if err != nil {
		c.logger.WarnContext(ctx, "AWS account detection: could not build the AWS configuration", slog.Any("error", err))
		return service.AwsAccountLookup{Status: service.AwsAccountFailed}
	}

	identity, err := sts.NewFromConfig(cfg).GetCallerIdentity(ctx, &sts.GetCallerIdentityInput{})
	if ctx.Err() != nil {
		c.logger.WarnContext(ctx, "AWS account detection: gave up after "+detectionTimeout.String()+" without an answer from AWS")
		return service.AwsAccountLookup{Status: service.AwsAccountFailed}
	}
	// The request could not be signed because the default credential chain found nothing, which is the
	// normal outcome when Infisical is not on AWS.
	var unsigned *v4.SigningError
	if errors.As(err, &unsigned) {
		c.logger.DebugContext(ctx, "AWS account detection: no AWS credentials found, so the instance is not running on AWS")
		return service.AwsAccountLookup{Status: service.AwsAccountNoCredentials}
	}
	if err != nil {
		c.logger.WarnContext(ctx, "AWS account detection: could not read the AWS account ID with STS GetCallerIdentity", slog.Any("error", err))
		return service.AwsAccountLookup{Status: service.AwsAccountFailed}
	}
	if identity.Account == nil || *identity.Account == "" {
		return service.AwsAccountLookup{Status: service.AwsAccountFailed}
	}
	return service.AwsAccountLookup{Status: service.AwsAccountFound, AccountID: *identity.Account}
}
