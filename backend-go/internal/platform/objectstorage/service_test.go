package objectstorage_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/aws/smithy-go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/objectstorage"
)

const connectionID = "3c9f8b1e-8f0a-4a44-9a59-5d0c0f3f6f10"

type fakeBucket struct {
	base string // prefix of signed links; defaults to https://signed/

	presignedPuts []objectstorage.PresignedPut
	puts          []objectstorage.CreateOnlyPut
	signedGets    []string
	listedFolders []string
	testWrites    [][2]string

	presignErr, listErr, checkListErr, writeErr error
	alreadyStored                               bool
}

func (b *fakeBucket) link(key string) string {
	if b.base == "" {
		return "https://signed/" + key
	}
	return b.base + "/" + key + "?X-Amz-Signature=abc"
}

func (b *fakeBucket) PresignCreateOnlyPut(_ context.Context, put objectstorage.PresignedPut) (string, error) {
	if b.presignErr != nil {
		return "", b.presignErr
	}
	b.presignedPuts = append(b.presignedPuts, put)
	return b.link(put.Key), nil
}

func (b *fakeBucket) PutCreateOnly(_ context.Context, put objectstorage.CreateOnlyPut) (bool, error) {
	if b.writeErr != nil {
		return false, b.writeErr
	}
	b.puts = append(b.puts, put)
	return b.alreadyStored, nil
}

func (b *fakeBucket) PresignGet(_ context.Context, key string, _ time.Duration) (string, error) {
	b.signedGets = append(b.signedGets, key)
	return b.link(key), nil
}

func (b *fakeBucket) ListPage(_ context.Context, prefix, _ string, _ int) (objectstorage.Page, error) {
	return objectstorage.Page{}, b.listErr
}

func (b *fakeBucket) CheckListAccess(_ context.Context, prefix string) error {
	b.listedFolders = append(b.listedFolders, prefix)
	return b.checkListErr
}

func (b *fakeBucket) WriteTestObject(_ context.Context, key, tagging string) error {
	b.testWrites = append(b.testWrites, [2]string{key, tagging})
	return b.writeErr
}

type fakeConnections struct {
	connection *objectstorage.Connection
	credErr    error
	asked      []string
}

func (c *fakeConnections) Find(context.Context, string) (*objectstorage.Connection, error) {
	return c.connection, nil
}

func (c *fakeConnections) AWSCredentials(_ context.Context, id, region, projectType string) (objectstorage.Credentials, error) {
	c.asked = append(c.asked, id+"|"+region+"|"+projectType)
	return objectstorage.Credentials{AccessKeyID: "ASIA", SecretAccessKey: "s"}, c.credErr
}

type counterFunc func(ctx context.Context, key string, value int64) (int64, error)

func (f counterFunc) IncrementByIfUnderLimitWithFixedExpiry(ctx context.Context, key string, value, _ int64, _ time.Duration) (int64, error) {
	return f(ctx, key, value)
}

type opened struct {
	region, bucket string
	credentials    *objectstorage.Credentials
}

type harness struct {
	service     *objectstorage.Service
	bucket      *fakeBucket
	connections *fakeConnections
	opened      []opened
	counted     map[string]int64
	logs        *strings.Builder
	outcomes    []objectstorage.UploadOutcome
	deps        objectstorage.Deps
}

var logsNamespace = func() objectstorage.Namespace {
	namespace, err := objectstorage.DefineNamespace("agent-vault.session-logs", "agent-vault", "sessions/{sessionId}/logs/{file}")
	if err != nil {
		panic(err)
	}
	return namespace
}()

var externalStorage = objectstorage.ExternalStorage{
	AppConnectionID: connectionID, Bucket: "customer-bucket", Region: "eu-west-1",
	KeyPrefix: "inf-logs", ProjectType: "agent-vault",
}

func build(t *testing.T, change func(*objectstorage.Deps)) *harness {
	t.Helper()
	h := &harness{bucket: &fakeBucket{}, counted: map[string]int64{}, logs: &strings.Builder{}}
	h.connections = &fakeConnections{connection: &objectstorage.Connection{ID: connectionID, OrgID: orgID, App: "aws", Name: "prod-logs"}}
	h.deps = objectstorage.Deps{
		Logger:      slog.New(slog.NewTextHandler(h.logs, nil)),
		Default:     &objectstorage.DefaultStorage{Bucket: "instance-bucket", Region: "us-east-1", Prefix: "infisical"},
		Connections: h.connections,
		Counter: counterFunc(func(_ context.Context, key string, value int64) (int64, error) {
			h.counted[key] += value
			return h.counted[key], nil
		}),
		OpenBucket: func(region, bucket string, credentials *objectstorage.Credentials) objectstorage.Bucket {
			h.opened = append(h.opened, opened{region, bucket, credentials})
			return h.bucket
		},
		IsCloud: true,
		SiteURL: "https://app.example.com",
		ObserveUpload: func(_ objectstorage.StorageType, outcome objectstorage.UploadOutcome, _ int64) {
			h.outcomes = append(h.outcomes, outcome)
		},
		Now: func() time.Time { return time.Date(2026, 3, 4, 23, 59, 0, 0, time.UTC) },
	}
	if change != nil {
		change(&h.deps)
	}
	h.service = objectstorage.New(h.deps)
	require.NoError(t, h.service.RegisterNamespaces(logsNamespace))
	return h
}

func (h *harness) defaultFolder(t *testing.T) *objectstorage.Folder {
	t.Helper()
	location, err := h.service.OpenDefault(orgID)
	require.NoError(t, err)
	return folderOf(t, location)
}

func folderOf(t *testing.T, location *objectstorage.Location) *objectstorage.Folder {
	t.Helper()
	namespace, err := location.Namespace(logsNamespace)
	require.NoError(t, err)
	folder, err := namespace.Folder(map[string]string{"sessionId": "sess-1"})
	require.NoError(t, err)
	return folder
}

var upload = objectstorage.Upload{Name: "chunk.json.enc", Bytes: 4096, SHA256Base64: "abc=", Expires: 5 * time.Minute}

func storageError(t *testing.T, err error) *objectstorage.Error {
	t.Helper()
	var storageErr *objectstorage.Error
	require.ErrorAs(t, err, &storageErr)
	return storageErr
}

func TestDefaultStorage_SignsUnderPrefixOrgAndProductWithRetentionTag(t *testing.T) {
	h := build(t, nil)
	withRetention := upload
	withRetention.RetentionDays = 90

	signed, err := h.defaultFolder(t).PresignPut(context.Background(), withRetention)

	require.NoError(t, err)
	key := "infisical/orgs/" + orgID + "/agent-vault/sessions/sess-1/logs/chunk.json.enc"
	assert.Equal(t, &objectstorage.SignedUpload{Key: key, URL: "https://signed/" + key}, signed)
	assert.Equal(t, []objectstorage.PresignedPut{{
		Key: key, ContentLength: 4096, SHA256Base64: "abc=", Expires: 5 * time.Minute, Tagging: "retention=90d",
	}}, h.bucket.presignedPuts)
	assert.Equal(t, []opened{{"us-east-1", "instance-bucket", nil}}, h.opened)
	assert.Equal(t, []objectstorage.UploadOutcome{objectstorage.UploadAdmitted}, h.outcomes)
}

func TestDefaultStorage_RetentionFallsBackTo30Days(t *testing.T) {
	for _, days := range []int{0, -3} {
		h := build(t, nil)
		withRetention := upload
		withRetention.RetentionDays = days
		_, err := h.defaultFolder(t).PresignPut(context.Background(), withRetention)
		require.NoError(t, err)
		assert.Equal(t, "retention=30d", h.bucket.presignedPuts[0].Tagging)
	}
}

func TestDefaultStorage_ReusesOneClient(t *testing.T) {
	h := build(t, nil)
	h.defaultFolder(t)
	h.defaultFolder(t)
	assert.Len(t, h.opened, 1)
}

func TestDefaultStorage_UnconfiguredInstance(t *testing.T) {
	h := build(t, func(deps *objectstorage.Deps) { deps.Default = nil })
	_, err := h.service.OpenDefault(orgID)
	storageErr := storageError(t, err)
	assert.Equal(t, objectstorage.ReasonUnconfigured, storageErr.Reason)
	assert.Equal(t, objectstorage.StorageDefault, storageErr.StorageType)
}

func TestDefaultStorage_HasNoBucketCheckOrCORSProbe(t *testing.T) {
	h := build(t, nil)
	location, err := h.service.OpenDefault(orgID)
	require.NoError(t, err)
	namespace, err := location.Namespace(logsNamespace)
	require.NoError(t, err)

	require.EqualError(t, namespace.Check(context.Background()), "Only external storage is checked on save")
	_, err = namespace.PresignCORSProbe(context.Background(), time.Minute)
	require.EqualError(t, err, "Only external storage has a CORS probe")
	assert.Empty(t, h.bucket.testWrites)
}

func TestExternalStorage_SignsUnderCustomerPrefixWithoutTag(t *testing.T) {
	h := build(t, nil)
	location, err := h.service.OpenExternal(context.Background(), externalStorage, orgID)
	require.NoError(t, err)

	signed, err := folderOf(t, location).PresignPut(context.Background(), upload)

	require.NoError(t, err)
	assert.Equal(t, "inf-logs/orgs/"+orgID+"/agent-vault/sessions/sess-1/logs/chunk.json.enc", signed.Key)
	assert.Empty(t, h.bucket.presignedPuts[0].Tagging)
	assert.Equal(t, "customer-bucket", location.Bucket())
	assert.Equal(t, []string{connectionID + "|eu-west-1|agent-vault"}, h.connections.asked)
	assert.Equal(t, []opened{{"eu-west-1", "customer-bucket", &objectstorage.Credentials{AccessKeyID: "ASIA", SecretAccessKey: "s"}}}, h.opened)
}

func TestExternalStorage_MissingOrForeignConnectionReadsAsMissing(t *testing.T) {
	for name, connection := range map[string]*objectstorage.Connection{
		"missing":     nil,
		"another org": {ID: connectionID, OrgID: "other-org", App: "aws"},
	} {
		t.Run(name, func(t *testing.T) {
			h := build(t, nil)
			h.connections.connection = connection
			_, err := h.service.OpenExternal(context.Background(), externalStorage, orgID)
			storageErr := storageError(t, err)
			assert.Equal(t, objectstorage.ReasonConnectionInvalid, storageErr.Reason)
			assert.True(t, storageErr.IsConnectionMissing)
			assert.Empty(t, h.connections.asked)
			assert.Empty(t, h.opened)
		})
	}
}

func TestExternalStorage_ConnectionDeletedBeforeUseReadsAsMissing(t *testing.T) {
	h := build(t, nil)
	h.connections.credErr = objectstorage.ErrConnectionGone
	_, err := h.service.OpenExternal(context.Background(), externalStorage, orgID)
	assert.True(t, storageError(t, err).IsConnectionMissing)
}

func TestExternalStorage_NonAWSConnectionIsRefusedNamingItsApp(t *testing.T) {
	h := build(t, nil)
	h.connections.connection = &objectstorage.Connection{ID: connectionID, OrgID: orgID, App: "github", Name: "gh"}
	_, err := h.service.OpenExternal(context.Background(), externalStorage, orgID)
	storageErr := storageError(t, err)
	assert.Equal(t, objectstorage.ReasonConnectionInvalid, storageErr.Reason)
	assert.Equal(t, "gh", storageErr.ConnectionName)
	assert.Equal(t, "github", storageErr.ConnectionApp)
	assert.Equal(t, "customer-bucket", storageErr.Bucket)
	assert.Empty(t, h.connections.asked)
}

func TestExternalStorage_CredentialFailures(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		reason objectstorage.Reason
		cause  string
	}{
		{"AWS not answering is temporary", &smithy.GenericAPIError{Code: "ServiceUnavailable", Fault: smithy.FaultServer}, objectstorage.ReasonTemporary, ""},
		{"an STS refusal is shown", &smithy.GenericAPIError{Code: "AccessDenied", Message: "not authorized to perform sts:AssumeRole"}, objectstorage.ReasonConnectionInvalid, "not authorized to perform sts:AssumeRole"},
		{"a validation message is shown", errutil.BadRequest("Role ARN is not valid"), objectstorage.ReasonConnectionInvalid, "Role ARN is not valid"},
		{"anything else is hidden", errors.New("decrypt: bad key"), objectstorage.ReasonConnectionInvalid, "Infisical could not load its credentials"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := build(t, nil)
			h.connections.credErr = tc.err
			_, err := h.service.OpenExternal(context.Background(), externalStorage, orgID)
			storageErr := storageError(t, err)
			assert.Equal(t, tc.reason, storageErr.Reason)
			assert.Equal(t, tc.cause, storageErr.Cause)
			assert.Equal(t, "prod-logs", storageErr.ConnectionName)
			assert.Empty(t, h.opened)
		})
	}
}

func TestExternalStorage_BucketCheckListsThenWritesCheckFile(t *testing.T) {
	h := build(t, nil)
	location, err := h.service.OpenExternal(context.Background(), externalStorage, orgID)
	require.NoError(t, err)
	namespace, err := location.Namespace(logsNamespace)
	require.NoError(t, err)

	require.NoError(t, namespace.Check(context.Background()))

	productFolder := "inf-logs/orgs/" + orgID + "/agent-vault/"
	assert.Equal(t, []string{productFolder}, h.bucket.listedFolders)
	assert.Equal(t, [][2]string{{productFolder + ".check", ""}}, h.bucket.testWrites)
}

func TestExternalStorage_BucketCheckSaysWhichStepFailed(t *testing.T) {
	denied := &smithy.GenericAPIError{Code: "AccessDenied"}

	h := build(t, nil)
	h.bucket.writeErr = denied
	location, err := h.service.OpenExternal(context.Background(), externalStorage, orgID)
	require.NoError(t, err)
	namespace, err := location.Namespace(logsNamespace)
	require.NoError(t, err)
	storageErr := storageError(t, namespace.Check(context.Background()))
	assert.Equal(t, objectstorage.ReasonAccessDenied, storageErr.Reason)
	assert.Equal(t, objectstorage.StepWrite, storageErr.Step)

	h.bucket.checkListErr = denied
	storageErr = storageError(t, namespace.Check(context.Background()))
	assert.Equal(t, objectstorage.StepList, storageErr.Step)
	assert.Len(t, h.bucket.testWrites, 1, "a bucket that can't be listed is not written to")
}

func TestExternalStorage_CORSProbeIsALinkInTheProductFolder(t *testing.T) {
	h := build(t, nil)
	location, err := h.service.OpenExternal(context.Background(), externalStorage, orgID)
	require.NoError(t, err)
	namespace, err := location.Namespace(logsNamespace)
	require.NoError(t, err)

	link, err := namespace.PresignCORSProbe(context.Background(), time.Minute)

	require.NoError(t, err)
	assert.Equal(t, "https://signed/inf-logs/orgs/"+orgID+"/agent-vault/.cors-probe", link)
}

func TestFolders_RefuseUnregisteredNamespace(t *testing.T) {
	h := build(t, nil)
	location, err := h.service.OpenDefault(orgID)
	require.NoError(t, err)
	stranger, err := objectstorage.DefineNamespace("pam.recordings", "pam", "recordings/{file}")
	require.NoError(t, err)
	_, err = location.Namespace(stranger)
	require.ErrorContains(t, err, "used without being registered")
}

func TestFolders_WontSignADownloadOutsideTheFolder(t *testing.T) {
	h := build(t, nil)
	folder := h.defaultFolder(t)

	_, err := folder.PresignGet(context.Background(), "infisical/orgs/other-org/agent-vault/sessions/s/logs/a", time.Minute)
	require.EqualError(t, err, "Refusing to sign a link outside the folder")
	assert.Empty(t, h.bucket.signedGets)

	link, err := folder.PresignGet(context.Background(), folder.Prefix()+"a.json", time.Minute)
	require.NoError(t, err)
	assert.Equal(t, "https://signed/"+folder.Prefix()+"a.json", link)
}

func TestFolders_RefusedListingBecomesAStorageError(t *testing.T) {
	h := build(t, nil)
	h.bucket.listErr = &smithy.GenericAPIError{Code: "AccessDenied"}
	_, err := h.defaultFolder(t).List(context.Background(), "", 100)
	storageErr := storageError(t, err)
	assert.Equal(t, objectstorage.ReasonAccessDenied, storageErr.Reason)
	assert.Equal(t, objectstorage.StepList, storageErr.Step)
	assert.Equal(t, "instance-bucket", storageErr.Bucket)
}

func TestRegisterNamespaces_RefusesOneThatBreaksTheRules(t *testing.T) {
	h := build(t, nil)
	clash, err := objectstorage.DefineNamespace("agent-vault.other", "agent-vault", "logs/{file}")
	require.NoError(t, err)
	require.ErrorContains(t, h.service.RegisterNamespaces(clash), "also uses")

	location, err := h.service.OpenDefault(orgID)
	require.NoError(t, err)
	_, err = location.Namespace(clash)
	require.Error(t, err, "a refused namespace is not registered")
}

func TestPutCreateOnly_StoresAndReportsAnExistingFile(t *testing.T) {
	h := build(t, nil)
	h.bucket.alreadyStored = true
	file := objectstorage.StoredFile{Name: "a.json", Body: []byte("hello"), SHA256Base64: "abc="}

	key, alreadyStored, err := h.defaultFolder(t).PutCreateOnly(context.Background(), file)

	require.NoError(t, err)
	assert.True(t, alreadyStored)
	assert.Equal(t, "infisical/orgs/"+orgID+"/agent-vault/sessions/sess-1/logs/a.json", key)
	assert.Equal(t, "retention=30d", h.bucket.puts[0].Tagging)
	assert.Equal(t, map[string]int64{"object-storage:daily-bytes:" + orgID + ":2026-03-04": 5}, h.counted)

	h.bucket.writeErr = &smithy.GenericAPIError{Code: "AccessDenied"}
	_, _, err = h.defaultFolder(t).PutCreateOnly(context.Background(), file)
	assert.Equal(t, objectstorage.StepWrite, storageError(t, err).Step)
}

func TestDailyCap_CountsEachLinkAsAtLeast16KiBAgainstTheUTCDay(t *testing.T) {
	h := build(t, nil)
	folder := h.defaultFolder(t)
	big := upload
	big.Name, big.Bytes = "big.enc", 1_000_000

	_, err := folder.PresignPut(context.Background(), upload)
	require.NoError(t, err)
	_, err = folder.PresignPut(context.Background(), big)
	require.NoError(t, err)

	assert.Equal(t, map[string]int64{"object-storage:daily-bytes:" + orgID + ":2026-03-04": 16*1024 + 1_000_000}, h.counted)
}

func TestDailyCap_OverTheCapTheLinkIsRefusedWithA429(t *testing.T) {
	h := build(t, func(deps *objectstorage.Deps) {
		deps.Counter = counterFunc(func(context.Context, string, int64) (int64, error) { return keystore.Rejected, nil })
	})
	folder := h.defaultFolder(t)

	_, err := folder.PresignPut(context.Background(), upload)
	_, _, putErr := folder.PutCreateOnly(context.Background(), objectstorage.StoredFile{Name: "a.json", Body: []byte("x")})

	for _, refused := range []error{err, putErr} {
		var quota *errutil.Error
		require.ErrorAs(t, refused, &quota)
		assert.Equal(t, http.StatusTooManyRequests, quota.Status)
		assert.Equal(t, "This organization has uploaded as much as it can today. Uploads resume after 00:00 UTC.", quota.Message)
	}
	assert.Empty(t, h.bucket.puts, "a capped file is not stored")
	assert.Equal(t, []objectstorage.UploadOutcome{objectstorage.UploadCapped, objectstorage.UploadCapped}, h.outcomes)
	assert.Equal(t, 1, strings.Count(h.logs.String(), "reached its daily upload cap"), "logged once a day per org")
}

func TestDailyCap_ALinkThatFailsToSignIsNotCounted(t *testing.T) {
	h := build(t, nil)
	h.bucket.presignErr = &smithy.GenericAPIError{Code: "InvalidAccessKeyId"}
	_, err := h.defaultFolder(t).PresignPut(context.Background(), upload)
	assert.Equal(t, objectstorage.ReasonCredentialsInvalid, storageError(t, err).Reason)
	assert.Empty(t, h.counted)
	assert.Empty(t, h.outcomes)
}

func TestDailyCap_SlowOrFailingRedisAllowsTheUpload(t *testing.T) {
	slow := counterFunc(func(ctx context.Context, _ string, _ int64) (int64, error) {
		<-ctx.Done()
		return 0, ctx.Err()
	})
	failing := counterFunc(func(context.Context, string, int64) (int64, error) { return 0, errors.New("redis down") })
	for name, counter := range map[string]objectstorage.DailyCounter{"slow": slow, "failing": failing} {
		t.Run(name, func(t *testing.T) {
			h := build(t, func(deps *objectstorage.Deps) { deps.Counter = counter })
			started := time.Now()
			signed, err := h.defaultFolder(t).PresignPut(context.Background(), upload)
			require.NoError(t, err)
			assert.NotEmpty(t, signed.URL)
			assert.Less(t, time.Since(started), 2*time.Second)
		})
	}
}

func TestDailyCap_ACancelledRequestIsNotAllowedThrough(t *testing.T) {
	h := build(t, func(deps *objectstorage.Deps) {
		deps.Counter = counterFunc(func(ctx context.Context, _ string, _ int64) (int64, error) { return 0, ctx.Err() })
	})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := h.defaultFolder(t).PresignPut(ctx, upload)
	require.ErrorIs(t, err, context.Canceled)
}

func TestDailyCap_ExternalAndSelfHostedBucketsAreNotCounted(t *testing.T) {
	h := build(t, nil)
	location, err := h.service.OpenExternal(context.Background(), externalStorage, orgID)
	require.NoError(t, err)
	_, err = folderOf(t, location).PresignPut(context.Background(), upload)
	require.NoError(t, err)
	assert.Empty(t, h.counted)

	selfHosted := build(t, func(deps *objectstorage.Deps) { deps.IsCloud = false })
	_, err = selfHosted.defaultFolder(t).PresignPut(context.Background(), upload)
	require.NoError(t, err)
	assert.Empty(t, selfHosted.counted)
	assert.Equal(t, []objectstorage.UploadOutcome{objectstorage.UploadAdmitted}, selfHosted.outcomes)
}

// s3Stub answers the startup check's GET and OPTIONS requests.
type s3Stub struct {
	getStatus   int
	allowOrigin string
	requests    []string
}

func (s *s3Stub) serve(t *testing.T) *httptest.Server {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.requests = append(s.requests, r.Method+" "+r.URL.Path+"?"+r.URL.RawQuery+" origin="+r.Header.Get("Origin")+" acrm="+r.Header.Get("Access-Control-Request-Method"))
		if r.Method == http.MethodOptions {
			if s.allowOrigin != "" {
				w.Header().Set("Access-Control-Allow-Origin", s.allowOrigin)
			}
			return
		}
		w.WriteHeader(s.getStatus)
		_, _ = io.WriteString(w, "infisical-access-check")
	}))
	t.Cleanup(server.Close)
	return server
}

func TestCheckDefaultStorage_NothingWithoutABucket(t *testing.T) {
	h := build(t, func(deps *objectstorage.Deps) { deps.Default = nil })
	h.service.CheckDefaultStorage(context.Background())
	assert.Empty(t, h.opened)
	assert.Empty(t, h.logs.String())
}

func TestCheckDefaultStorage_ListsWritesReadsBackAndChecksBrowsers(t *testing.T) {
	stub := &s3Stub{getStatus: 200, allowOrigin: "https://app.example.com"}
	h := build(t, func(deps *objectstorage.Deps) { deps.SiteURL = "https://app.example.com/some/path" })
	h.bucket.base = stub.serve(t).URL

	h.service.CheckDefaultStorage(context.Background())

	assert.Equal(t, []string{"infisical/orgs/"}, h.bucket.listedFolders)
	assert.Equal(t, [][2]string{{"infisical/orgs/.check", "retention=30d"}}, h.bucket.testWrites)
	assert.Equal(t, []string{
		"GET /infisical/orgs/.check?X-Amz-Signature=abc origin= acrm=",
		"OPTIONS /infisical/orgs/.cors-probe? origin=https://app.example.com acrm=GET",
	}, stub.requests)
	assert.Contains(t, h.logs.String(), "default storage is ready")
	assert.NotContains(t, h.logs.String(), "level=ERROR")
}

func TestCheckDefaultStorage_LogsAMissingCORSRule(t *testing.T) {
	for _, allowOrigin := range []string{"", "https://other.example.com"} {
		stub := &s3Stub{getStatus: 200, allowOrigin: allowOrigin}
		h := build(t, nil)
		h.bucket.base = stub.serve(t).URL
		h.service.CheckDefaultStorage(context.Background())
		assert.Contains(t, h.logs.String(), "add the CORS rule from the setup guide")
		assert.NotContains(t, h.logs.String(), "default storage is ready")
	}

	wildcard := &s3Stub{getStatus: 200, allowOrigin: "*"}
	h := build(t, nil)
	h.bucket.base = wildcard.serve(t).URL
	h.service.CheckDefaultStorage(context.Background())
	assert.Contains(t, h.logs.String(), "default storage is ready")
}

func TestCheckDefaultStorage_LogsAMissingGetObject(t *testing.T) {
	stub := &s3Stub{getStatus: 403, allowOrigin: "*"}
	h := build(t, nil)
	h.bucket.base = stub.serve(t).URL
	h.service.CheckDefaultStorage(context.Background())
	assert.Contains(t, h.logs.String(), "grant s3:GetObject")
	assert.Contains(t, h.logs.String(), "status=403")
	assert.NotContains(t, h.logs.String(), "default storage is ready")
}

func TestCheckDefaultStorage_SkipsCORSWithoutASiteURL(t *testing.T) {
	stub := &s3Stub{getStatus: 200}
	h := build(t, func(deps *objectstorage.Deps) { deps.SiteURL = "" })
	h.bucket.base = stub.serve(t).URL
	h.service.CheckDefaultStorage(context.Background())
	assert.Len(t, stub.requests, 1)
	assert.Contains(t, h.logs.String(), "SITE_URL isn't set")
	assert.Contains(t, h.logs.String(), "default storage is ready")
}

func TestCheckDefaultStorage_LogsARefusedWriteAndStillChecksBrowsers(t *testing.T) {
	stub := &s3Stub{getStatus: 200, allowOrigin: "*"}
	h := build(t, nil)
	h.bucket.base = stub.serve(t).URL
	h.bucket.writeErr = &smithy.GenericAPIError{Code: "AccessDenied", Message: "denied"}
	h.service.CheckDefaultStorage(context.Background())
	assert.Contains(t, h.logs.String(), "grant s3:PutObject and s3:PutObjectTagging")
	assert.Contains(t, h.logs.String(), "AccessDenied")
	assert.Len(t, stub.requests, 1, "the test file is not read back, the CORS rule is still checked")
	assert.NotContains(t, h.logs.String(), "default storage is ready")
}

func TestCheckDefaultStorage_StopsAtABucketItCantList(t *testing.T) {
	h := build(t, nil)
	h.bucket.checkListErr = &smithy.GenericAPIError{Code: "NoSuchBucket", Message: "no bucket"}
	h.service.CheckDefaultStorage(context.Background())
	assert.Contains(t, h.logs.String(), "can't be listed")
	assert.Empty(t, h.bucket.testWrites)
	assert.Empty(t, h.bucket.signedGets)
}
