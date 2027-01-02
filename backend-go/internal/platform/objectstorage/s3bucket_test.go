package objectstorage

import (
	"context"
	"net/url"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestS3Bucket_UploadLinkBindsSizeChecksumAndCreateOnlyAsHeaders(t *testing.T) {
	bucket := newS3Bucket(S3Options{}, "us-east-1", "logs", &Credentials{AccessKeyID: "AKIA", SecretAccessKey: "s"})

	link, err := bucket.PresignCreateOnlyPut(context.Background(), PresignedPut{
		Key: "orgs/o/a.enc", ContentLength: 10, SHA256Base64: "abc=", Expires: 5 * time.Minute, Tagging: "retention=30d",
	})

	require.NoError(t, err)
	parsed, err := url.Parse(link)
	require.NoError(t, err)
	query := parsed.Query()
	assert.Equal(t, "logs.s3.us-east-1.amazonaws.com", parsed.Host)
	assert.Equal(t, "/orgs/o/a.enc", parsed.Path)
	assert.Equal(t, "content-length;content-type;host;if-none-match;x-amz-checksum-sha256", query.Get("X-Amz-SignedHeaders"))
	assert.Equal(t, "retention=30d", query.Get("x-amz-tagging"))
	assert.Equal(t, "300", query.Get("X-Amz-Expires"))
	assert.False(t, query.Has("X-Amz-Checksum-Sha256"), "the checksum must be sent as a header, not carried in the link")
}

func TestS3Bucket_UploadLinkWithoutTagAndDownloadLink(t *testing.T) {
	bucket := newS3Bucket(S3Options{UseFIPSEndpoint: true}, "us-east-1", "logs", &Credentials{AccessKeyID: "AKIA", SecretAccessKey: "s", SessionToken: "tok"})

	link, err := bucket.PresignCreateOnlyPut(context.Background(), PresignedPut{Key: "a.enc", ContentLength: 1, SHA256Base64: "abc=", Expires: time.Minute})
	require.NoError(t, err)
	parsed, err := url.Parse(link)
	require.NoError(t, err)
	assert.False(t, parsed.Query().Has("x-amz-tagging"))
	assert.Equal(t, "logs.s3-fips.us-east-1.amazonaws.com", parsed.Host)

	link, err = bucket.PresignGet(context.Background(), "a.enc", time.Minute)
	require.NoError(t, err)
	parsed, err = url.Parse(link)
	require.NoError(t, err)
	assert.Equal(t, "host", parsed.Query().Get("X-Amz-SignedHeaders"), "a download link needs no headers")
	assert.Equal(t, "tok", parsed.Query().Get("X-Amz-Security-Token"))
}

func TestS3Bucket_NoCredentialsInTheDefaultChain(t *testing.T) {
	t.Setenv("AWS_EC2_METADATA_DISABLED", "true")
	t.Setenv("AWS_ACCESS_KEY_ID", "")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "")
	t.Setenv("AWS_PROFILE", "")
	t.Setenv("AWS_WEB_IDENTITY_TOKEN_FILE", "")
	t.Setenv("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "")
	t.Setenv("AWS_CONTAINER_CREDENTIALS_FULL_URI", "")
	t.Setenv("HOME", t.TempDir())
	bucket := newS3Bucket(S3Options{}, "us-east-1", "logs", nil)

	_, err := bucket.PresignGet(context.Background(), "a", time.Minute)

	require.ErrorIs(t, err, ErrNoCredentials)
	wrapped := Wrap(err, Call{StorageType: StorageDefault, Bucket: "logs", Region: "us-east-1"})
	var storageErr *Error
	require.ErrorAs(t, wrapped, &storageErr)
	assert.Equal(t, ReasonCredentialsInvalid, storageErr.Reason)
}
