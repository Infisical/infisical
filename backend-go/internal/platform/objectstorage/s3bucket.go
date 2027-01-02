package objectstorage

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	awshttp "github.com/aws/aws-sdk-go-v2/aws/transport/http"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/smithy-go/middleware"
	smithyhttp "github.com/aws/smithy-go/transport/http"
)

const (
	s3ConnectTimeout = 5 * time.Second
	s3RequestTimeout = 15 * time.Second
	// s3CallTimeout bounds one call with its retries.
	s3CallTimeout = 45 * time.Second

	octetStream = "application/octet-stream"
)

// S3Options are the instance-wide settings of every S3 client.
type S3Options struct {
	// UseFIPSEndpoint sends requests to the region's FIPS endpoint, for an instance in FIPS mode.
	UseFIPSEndpoint bool
	// Endpoint overrides the S3 endpoint with a path-style one (MinIO, a test server).
	Endpoint string
}

type s3Bucket struct {
	bucket  string
	client  *s3.Client
	presign *s3.PresignClient
	// configErr is why the client could not be built; every call returns it.
	configErr error
}

// OpenS3Bucket returns the Deps.OpenBucket function for real S3 buckets. Building a client makes
// no request, so a bad region or missing credentials surface on the first call.
func OpenS3Bucket(options S3Options) func(region, bucket string, creds *Credentials) Bucket {
	return func(region, bucket string, creds *Credentials) Bucket {
		return newS3Bucket(options, region, bucket, creds)
	}
}

func newS3Bucket(options S3Options, region, bucket string, creds *Credentials) *s3Bucket {
	transport := awshttp.NewBuildableClient().
		WithTimeout(s3RequestTimeout).
		WithDialerOptions(func(dialer *net.Dialer) { dialer.Timeout = s3ConnectTimeout })
	loadOptions := []func(*config.LoadOptions) error{config.WithRegion(region), config.WithHTTPClient(transport)}
	if creds != nil {
		loadOptions = append(loadOptions, config.WithCredentialsProvider(
			credentials.NewStaticCredentialsProvider(creds.AccessKeyID, creds.SecretAccessKey, creds.SessionToken)))
	}
	if options.Endpoint == "" && options.UseFIPSEndpoint {
		loadOptions = append(loadOptions, config.WithUseFIPSEndpoint(aws.FIPSEndpointStateEnabled))
	}
	// The load reads shared config files and the environment; it makes no network call.
	cfg, err := config.LoadDefaultConfig(context.Background(), loadOptions...)
	if err != nil {
		return &s3Bucket{bucket: bucket, configErr: err}
	}
	client := s3.NewFromConfig(cfg, func(o *s3.Options) {
		if options.Endpoint != "" {
			o.BaseEndpoint = aws.String(options.Endpoint)
			o.UsePathStyle = true
			o.RequestChecksumCalculation = aws.RequestChecksumCalculationWhenRequired
			o.ResponseChecksumValidation = aws.ResponseChecksumValidationWhenRequired
		}
	})
	return &s3Bucket{bucket: bucket, client: client, presign: s3.NewPresignClient(client)}
}

// noCredentials turns the SDK's "nothing in the credential chain" failure into ErrNoCredentials.
func noCredentials(err error) error {
	var apiErr interface{ ErrorCode() string }
	if err != nil && !errors.As(err, &apiErr) && isCredentialChainFailure(err) {
		return errors.Join(ErrNoCredentials, err)
	}
	return err
}

func isCredentialChainFailure(err error) bool {
	message := err.Error()
	return strings.Contains(message, "get credentials") || strings.Contains(message, "failed to retrieve credentials")
}

func optionalString(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

// uploadLinkSigner signs upload links with every header left a header. The uploader then has to
// send content-length, if-none-match and x-amz-checksum-sha256, so S3 itself refuses a body of
// another size or content, or an overwrite; hoisted into the query they would bind nothing.
var uploadLinkSigner = v4.NewSigner(func(o *v4.SignerOptions) {
	o.DisableHeaderHoisting = true
	o.DisableURIPathEscaping = true
})

// tagInQuery puts the tag set in the link, so the uploader need not know it to use the link.
func tagInQuery(tagging string) func(*middleware.Stack) error {
	return func(stack *middleware.Stack) error {
		return stack.Build.Add(middleware.BuildMiddlewareFunc("TagInQuery",
			func(ctx context.Context, in middleware.BuildInput, next middleware.BuildHandler) (middleware.BuildOutput, middleware.Metadata, error) {
				if req, ok := in.Request.(*smithyhttp.Request); ok {
					query := req.URL.Query()
					query.Set("x-amz-tagging", tagging)
					req.URL.RawQuery = query.Encode()
				}
				return next.HandleBuild(ctx, in)
			}), middleware.After)
	}
}

func (b *s3Bucket) PresignCreateOnlyPut(ctx context.Context, put PresignedPut) (string, error) {
	if b.configErr != nil {
		return "", b.configErr
	}
	signed, err := b.presign.PresignPutObject(ctx, &s3.PutObjectInput{
		Bucket:         &b.bucket,
		Key:            &put.Key,
		ContentLength:  &put.ContentLength,
		ContentType:    aws.String(octetStream),
		IfNoneMatch:    aws.String("*"),
		ChecksumSHA256: &put.SHA256Base64,
	}, func(o *s3.PresignOptions) {
		o.Expires = put.Expires
		o.Presigner = uploadLinkSigner
		if put.Tagging != "" {
			o.ClientOptions = append(o.ClientOptions, s3.WithAPIOptions(tagInQuery(put.Tagging)))
		}
	})
	if err != nil {
		return "", noCredentials(err)
	}
	return signed.URL, nil
}

func (b *s3Bucket) PresignGet(ctx context.Context, key string, expires time.Duration) (string, error) {
	if b.configErr != nil {
		return "", b.configErr
	}
	signed, err := b.presign.PresignGetObject(ctx, &s3.GetObjectInput{Bucket: &b.bucket, Key: &key},
		s3.WithPresignExpires(expires))
	if err != nil {
		return "", noCredentials(err)
	}
	return signed.URL, nil
}

func (b *s3Bucket) PutCreateOnly(ctx context.Context, put CreateOnlyPut) (bool, error) {
	if b.configErr != nil {
		return false, b.configErr
	}
	ctx, cancel := context.WithTimeout(ctx, s3CallTimeout)
	defer cancel()
	_, err := b.client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:         &b.bucket,
		Key:            &put.Key,
		Body:           bytes.NewReader(put.Body),
		ContentLength:  aws.Int64(int64(len(put.Body))),
		ContentType:    aws.String(octetStream),
		IfNoneMatch:    aws.String("*"),
		ChecksumSHA256: &put.SHA256Base64,
		Tagging:        optionalString(put.Tagging),
	})
	if err != nil {
		var response *awshttp.ResponseError
		if errors.As(err, &response) && response.HTTPStatusCode() == http.StatusPreconditionFailed {
			return true, nil
		}
		return false, noCredentials(err)
	}
	return false, nil
}

func (b *s3Bucket) ListPage(ctx context.Context, prefix, startAfter string, maxKeys int) (Page, error) {
	if b.configErr != nil {
		return Page{}, b.configErr
	}
	ctx, cancel := context.WithTimeout(ctx, s3CallTimeout)
	defer cancel()
	res, err := b.client.ListObjectsV2(ctx, &s3.ListObjectsV2Input{
		Bucket: &b.bucket, Prefix: &prefix, StartAfter: optionalString(startAfter), MaxKeys: aws.Int32(int32(maxKeys)),
	})
	if err != nil {
		return Page{}, noCredentials(err)
	}
	page := Page{IsTruncated: aws.ToBool(res.IsTruncated), Objects: make([]Object, 0, len(res.Contents))}
	for _, object := range res.Contents {
		if object.Key != nil && object.Size != nil {
			page.Objects = append(page.Objects, Object{Key: *object.Key, Size: *object.Size})
		}
	}
	return page, nil
}

func (b *s3Bucket) CheckListAccess(ctx context.Context, prefix string) error {
	_, err := b.ListPage(ctx, prefix, "", 1)
	return err
}

func (b *s3Bucket) WriteTestObject(ctx context.Context, key, tagging string) error {
	if b.configErr != nil {
		return b.configErr
	}
	ctx, cancel := context.WithTimeout(ctx, s3CallTimeout)
	defer cancel()
	_, err := b.client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:      &b.bucket,
		Key:         &key,
		Body:        bytes.NewReader([]byte("infisical-access-check")),
		ContentType: aws.String(octetStream),
		Tagging:     optionalString(tagging),
	})
	return noCredentials(err)
}
