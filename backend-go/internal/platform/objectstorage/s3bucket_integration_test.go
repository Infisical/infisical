//go:build integration

package objectstorage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/wait"
)

// s3Endpoint returns an S3-compatible endpoint: OBJECT_STORAGE_TEST_S3_ENDPOINT when set, otherwise
// a LocalStack container started for the test.
func s3Endpoint(t *testing.T) string {
	t.Helper()
	if endpoint := os.Getenv("OBJECT_STORAGE_TEST_S3_ENDPOINT"); endpoint != "" {
		return endpoint
	}
	ctx := context.Background()
	container, err := testcontainers.GenericContainer(ctx, testcontainers.GenericContainerRequest{
		ContainerRequest: testcontainers.ContainerRequest{
			Image:        "localstack/localstack:3",
			ExposedPorts: []string{"4566/tcp"},
			Env:          map[string]string{"SERVICES": "s3"},
			WaitingFor:   wait.ForHTTP("/_localstack/health").WithPort("4566/tcp").WithStartupTimeout(2 * time.Minute),
		},
		Started: true,
	})
	if err != nil {
		t.Fatalf("starting LocalStack: %v", err)
	}
	t.Cleanup(func() { _ = container.Terminate(context.Background()) })
	endpoint, err := container.PortEndpoint(ctx, "4566/tcp", "http")
	if err != nil {
		t.Fatalf("LocalStack endpoint: %v", err)
	}
	return endpoint
}

func newTestBucket(t *testing.T) *s3Bucket {
	t.Helper()
	name := fmt.Sprintf("infisical-test-%d", time.Now().UnixNano())
	bucket := newS3Bucket(S3Options{Endpoint: s3Endpoint(t)}, "us-east-1", name,
		&Credentials{AccessKeyID: "test", SecretAccessKey: "test"})
	if bucket.configErr != nil {
		t.Fatalf("building client: %v", bucket.configErr)
	}
	if _, err := bucket.client.CreateBucket(context.Background(), &s3.CreateBucketInput{Bucket: &name}); err != nil {
		t.Fatalf("creating bucket: %v", err)
	}
	return bucket
}

func sha256Base64(body []byte) string {
	sum := sha256.Sum256(body)
	return base64.StdEncoding.EncodeToString(sum[:])
}

func upload(t *testing.T, link string, body []byte, header http.Header) *http.Response {
	t.Helper()
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPut, link, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("building upload: %v", err)
	}
	req.Header = header
	res, err := (&http.Client{Timeout: 30 * time.Second}).Do(req)
	if err != nil {
		t.Fatalf("uploading: %v", err)
	}
	t.Cleanup(func() { _ = res.Body.Close() })
	return res
}

func uploadHeaders(body []byte) http.Header {
	return http.Header{
		"Content-Type":          {octetStream},
		"If-None-Match":         {"*"},
		"X-Amz-Checksum-Sha256": {sha256Base64(body)},
	}
}

func TestS3Bucket_PresignedPutCreatesOnceAndTagsTheObject(t *testing.T) {
	bucket := newTestBucket(t)
	ctx := context.Background()
	body := []byte("session log line\n")
	key := "orgs/o1/pam/sessions/s1/logs/a.log"

	link, err := bucket.PresignCreateOnlyPut(ctx, PresignedPut{
		Key: key, ContentLength: int64(len(body)), SHA256Base64: sha256Base64(body),
		Expires: time.Minute, Tagging: "retention-days=30",
	})
	if err != nil {
		t.Fatalf("PresignCreateOnlyPut: %v", err)
	}
	if !strings.Contains(link, "x-amz-tagging=retention-days%3D30") {
		t.Errorf("link does not carry the tag set: %s", link)
	}
	for _, header := range []string{"content-length", "if-none-match", "x-amz-checksum-sha256"} {
		if !strings.Contains(link, header) {
			t.Errorf("link does not sign the %s header: %s", header, link)
		}
	}

	if res := upload(t, link, body, uploadHeaders(body)); res.StatusCode != http.StatusOK {
		payload, _ := io.ReadAll(res.Body)
		t.Fatalf("first upload: status %d: %s", res.StatusCode, payload)
	}
	if res := upload(t, link, body, uploadHeaders(body)); res.StatusCode != http.StatusPreconditionFailed {
		t.Errorf("second upload: status %d, want 412", res.StatusCode)
	}

	tags, err := bucket.client.GetObjectTagging(ctx, &s3.GetObjectTaggingInput{Bucket: &bucket.bucket, Key: &key})
	if err != nil {
		t.Fatalf("GetObjectTagging: %v", err)
	}
	if len(tags.TagSet) != 1 || *tags.TagSet[0].Key != "retention-days" || *tags.TagSet[0].Value != "30" {
		t.Errorf("tags = %+v", tags.TagSet)
	}

	download, err := bucket.PresignGet(ctx, key, time.Minute)
	if err != nil {
		t.Fatalf("PresignGet: %v", err)
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, download, http.NoBody)
	res, err := (&http.Client{Timeout: 30 * time.Second}).Do(req)
	if err != nil {
		t.Fatalf("downloading: %v", err)
	}
	defer func() { _ = res.Body.Close() }()
	got, _ := io.ReadAll(res.Body)
	if res.StatusCode != http.StatusOK || !bytes.Equal(got, body) {
		t.Errorf("download: status %d body %q", res.StatusCode, got)
	}
}

func TestS3Bucket_PresignedPutRefusesAnotherBody(t *testing.T) {
	bucket := newTestBucket(t)
	body := []byte("expected")
	link, err := bucket.PresignCreateOnlyPut(context.Background(), PresignedPut{
		Key: "orgs/o1/a.log", ContentLength: int64(len(body)), SHA256Base64: sha256Base64(body), Expires: time.Minute,
	})
	if err != nil {
		t.Fatalf("PresignCreateOnlyPut: %v", err)
	}

	other := []byte("tampered")
	headers := uploadHeaders(body)
	if res := upload(t, link, other, headers); res.StatusCode < 400 {
		t.Errorf("upload of another body: status %d, want a refusal", res.StatusCode)
	}
	page, err := bucket.ListPage(context.Background(), "orgs/o1/", "", 10)
	if err != nil {
		t.Fatalf("ListPage: %v", err)
	}
	if len(page.Objects) != 0 {
		t.Errorf("objects = %+v, want none stored", page.Objects)
	}
}

func TestS3Bucket_PutCreateOnlyReportsAlreadyStored(t *testing.T) {
	bucket := newTestBucket(t)
	ctx := context.Background()
	body := []byte("report")
	put := CreateOnlyPut{Key: "orgs/o1/report.csv", Body: body, SHA256Base64: sha256Base64(body), Tagging: "retention-days=7"}

	alreadyStored, err := bucket.PutCreateOnly(ctx, put)
	if err != nil || alreadyStored {
		t.Fatalf("first PutCreateOnly = %v, %v", alreadyStored, err)
	}
	alreadyStored, err = bucket.PutCreateOnly(ctx, put)
	if err != nil || !alreadyStored {
		t.Fatalf("second PutCreateOnly = %v, %v", alreadyStored, err)
	}
}

func TestS3Bucket_ListPagePagesByStartAfter(t *testing.T) {
	bucket := newTestBucket(t)
	ctx := context.Background()
	for _, name := range []string{"a", "b", "c"} {
		body := []byte(name)
		if _, err := bucket.PutCreateOnly(ctx, CreateOnlyPut{Key: "orgs/o1/" + name, Body: body, SHA256Base64: sha256Base64(body)}); err != nil {
			t.Fatalf("PutCreateOnly(%s): %v", name, err)
		}
	}
	if err := bucket.WriteTestObject(ctx, "orgs/o2/check", ""); err != nil {
		t.Fatalf("WriteTestObject: %v", err)
	}

	first, err := bucket.ListPage(ctx, "orgs/o1/", "", 2)
	if err != nil {
		t.Fatalf("ListPage: %v", err)
	}
	if !first.IsTruncated || len(first.Objects) != 2 || first.Objects[0].Key != "orgs/o1/a" || first.Objects[0].Size != 1 {
		t.Fatalf("first page = %+v", first)
	}
	second, err := bucket.ListPage(ctx, "orgs/o1/", first.Objects[1].Key, 2)
	if err != nil {
		t.Fatalf("ListPage: %v", err)
	}
	if second.IsTruncated || len(second.Objects) != 1 || second.Objects[0].Key != "orgs/o1/c" {
		t.Fatalf("second page = %+v", second)
	}
	if err := bucket.CheckListAccess(ctx, "orgs/o1/"); err != nil {
		t.Errorf("CheckListAccess: %v", err)
	}
}

func TestS3Bucket_MissingBucketIsClassified(t *testing.T) {
	existing := newTestBucket(t)
	missing := newS3Bucket(S3Options{Endpoint: *existing.client.Options().BaseEndpoint}, "us-east-1", "infisical-test-missing",
		&Credentials{AccessKeyID: "test", SecretAccessKey: "test"})

	err := missing.CheckListAccess(context.Background(), "orgs/")
	if err == nil {
		t.Fatal("CheckListAccess on a missing bucket succeeded")
	}
	wrapped := Wrap(err, Call{StorageType: StorageExternal, Bucket: "infisical-test-missing", Region: "us-east-1", Step: StepList})
	var storageErr *Error
	if !errors.As(wrapped, &storageErr) || storageErr.Reason != ReasonBucketNotFound {
		t.Errorf("wrapped = %v", wrapped)
	}
}
