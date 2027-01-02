package objectstorage

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
)

const (
	dailyBytesCap = 1024 * 1024 * 1024
	// minCountedBytes is what a signed upload link counts for at least, so that many tiny links
	// cannot be had for free.
	minCountedBytes = 16 * 1024
	// dailyCounterTTL outlives the counter's UTC day wherever in it the counter began.
	dailyCounterTTL       = 48 * time.Hour
	dailyCapCheckTimeout  = 250 * time.Millisecond
	defaultRetentionDays  = 30
	accessCheckTimeout    = 15 * time.Second
	accessCheckLinkExpiry = time.Minute
)

// Credentials are AWS access keys. SessionToken is empty for long-lived keys.
type Credentials struct {
	AccessKeyID     string
	SecretAccessKey string
	SessionToken    string
}

// DefaultStorage is the bucket the instance is configured with (OBJECT_STORAGE_S3_*).
type DefaultStorage struct {
	Bucket string
	Region string
	// Prefix is empty when files go at the bucket's root.
	Prefix string
	// Credentials is nil to use the AWS default credential chain.
	Credentials *Credentials
}

// ExternalStorage is a customer's bucket, reached with one of their AWS app connections.
type ExternalStorage struct {
	AppConnectionID string
	Bucket          string
	Region          string
	KeyPrefix       string
	// ProjectType picks the external id used when assuming the connection's role.
	ProjectType string
}

// PresignedPut describes an upload link that only creates: it fails when the key already exists.
type PresignedPut struct {
	Key           string
	ContentLength int64
	SHA256Base64  string
	Expires       time.Duration
	// Tagging is a URL-encoded tag set, empty for none.
	Tagging string
}

// CreateOnlyPut describes a server-side upload that only creates.
type CreateOnlyPut struct {
	Key          string
	Body         []byte
	SHA256Base64 string
	Tagging      string
}

// Object is one listed object.
type Object struct {
	Key  string
	Size int64
}

// Page is one page of a listing.
type Page struct {
	Objects     []Object
	IsTruncated bool
}

// Bucket is the S3 calls the service makes against one bucket.
type Bucket interface {
	PresignCreateOnlyPut(ctx context.Context, put PresignedPut) (string, error)
	// PutCreateOnly reports alreadyStored when the key exists, which is not an error.
	PutCreateOnly(ctx context.Context, put CreateOnlyPut) (alreadyStored bool, err error)
	PresignGet(ctx context.Context, key string, expires time.Duration) (string, error)
	ListPage(ctx context.Context, prefix, startAfter string, maxKeys int) (Page, error)
	CheckListAccess(ctx context.Context, prefix string) error
	WriteTestObject(ctx context.Context, key, tagging string) error
}

// Connection is the part of an app connection the service reads before using it.
type Connection struct {
	ID    string
	OrgID string
	Name  string
	// App is the connection's provider, "aws" for the only one storage accepts.
	App string
}

const awsConnectionApp = "aws"

// ErrConnectionGone is returned by Connections.AWSCredentials when the connection was deleted
// between the lookup and the use.
var ErrConnectionGone = errors.New("objectstorage: the app connection no longer exists")

// Connections reads an org's app connections.
type Connections interface {
	// Find returns nil when there is no such connection.
	Find(ctx context.Context, id string) (*Connection, error)
	// AWSCredentials returns credentials for region from the connection, assuming its role with
	// projectType's external id where it has one. An error that wraps an *errutil.Error with a 400
	// status, or an STS API error, has a message fit to show the customer.
	AWSCredentials(ctx context.Context, id, region, projectType string) (Credentials, error)
}

// DailyCounter is the key store call behind the daily upload cap.
type DailyCounter interface {
	IncrementByIfUnderLimitWithFixedExpiry(ctx context.Context, key string, value, limit int64, expiry time.Duration) (int64, error)
}

// UploadOutcome says whether an upload was let through.
type UploadOutcome string

const (
	UploadAdmitted UploadOutcome = "admitted"
	UploadCapped   UploadOutcome = "capped"
)

// Deps are the service's dependencies.
type Deps struct {
	Logger *slog.Logger
	// Default is nil on an instance without a bucket.
	Default     *DefaultStorage
	Connections Connections
	Counter     DailyCounter
	// OpenBucket builds the client for one bucket; credentials is nil for the default chain.
	OpenBucket func(region, bucket string, credentials *Credentials) Bucket
	// IsCloud turns the daily cap on: a self-hosted instance's bucket is its own.
	IsCloud bool
	// SiteURL is the origin browsers download from; empty skips the CORS check at startup.
	SiteURL string
	// HTTP makes the startup check's requests to the bucket.
	HTTP *http.Client
	// ObserveUpload records the upload metric; nil records nothing.
	ObserveUpload func(storageType StorageType, outcome UploadOutcome, bytes int64)
	// Now defaults to time.Now.
	Now func() time.Time
}

// Service hands out folders in the instance's bucket or a customer's.
type Service struct {
	deps Deps

	mu            sync.Mutex
	namespaces    map[string]Namespace
	defaultBucket Bucket
	// capWarnedOn is the day each org's reaching the cap was last logged, to log it once a day.
	capWarnedOn map[string]string
}

// New builds the service.
func New(deps Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	if deps.HTTP == nil {
		deps.HTTP = http.DefaultClient
	}
	return &Service{deps: deps, namespaces: map[string]Namespace{}, capWarnedOn: map[string]string{}}
}

// RegisterNamespaces adds a product's namespaces, checked together with those already registered.
func (s *Service) RegisterNamespaces(namespaces ...Namespace) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	all := make([]Namespace, 0, len(s.namespaces)+len(namespaces))
	for _, namespace := range s.namespaces {
		all = append(all, namespace)
	}
	if err := CheckNamespaces(append(all, namespaces...)); err != nil {
		return err
	}
	for _, namespace := range namespaces {
		s.namespaces[namespace.ID] = namespace
	}
	return nil
}

// Location is one org's view of a bucket.
type Location struct {
	service     *Service
	bucket      Bucket
	storageType StorageType
	bucketName  string
	region      string
	prefix      string
	orgID       string
}

// Bucket is the bucket's name.
func (l *Location) Bucket() string { return l.bucketName }

func (s *Service) findDefault() *Location {
	if s.deps.Default == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.defaultBucket == nil {
		s.defaultBucket = s.deps.OpenBucket(s.deps.Default.Region, s.deps.Default.Bucket, s.deps.Default.Credentials)
	}
	return &Location{
		service: s, bucket: s.defaultBucket, storageType: StorageDefault,
		bucketName: s.deps.Default.Bucket, region: s.deps.Default.Region, prefix: s.deps.Default.Prefix,
	}
}

// OpenDefault opens the instance's bucket for orgID, or fails with ReasonUnconfigured.
func (s *Service) OpenDefault(orgID string) (*Location, error) {
	location := s.findDefault()
	if location == nil {
		return nil, &Error{Reason: ReasonUnconfigured, StorageType: StorageDefault}
	}
	location.orgID = orgID
	return location, nil
}

// OpenExternal opens a customer's bucket with their app connection, which must be an AWS
// connection of orgID.
func (s *Service) OpenExternal(ctx context.Context, storage ExternalStorage, orgID string) (*Location, error) {
	fail := func(reason Reason) *Error {
		return &Error{Reason: reason, StorageType: StorageExternal, Bucket: storage.Bucket, Region: storage.Region}
	}
	connection, err := s.deps.Connections.Find(ctx, storage.AppConnectionID)
	if err != nil {
		return nil, err
	}
	if connection != nil && connection.OrgID != orgID {
		s.deps.Logger.ErrorContext(ctx, "objectStorage: the storage connection is in another organization",
			"appConnectionId", connection.ID, "orgId", orgID)
	}
	if connection == nil || connection.OrgID != orgID {
		missing := fail(ReasonConnectionInvalid)
		missing.IsConnectionMissing = true
		return nil, missing
	}
	if connection.App != awsConnectionApp {
		wrongApp := fail(ReasonConnectionInvalid)
		wrongApp.ConnectionName, wrongApp.ConnectionApp = connection.Name, connection.App
		return nil, wrongApp
	}

	credentials, err := s.deps.Connections.AWSCredentials(ctx, connection.ID, storage.Region, storage.ProjectType)
	if err != nil {
		if errors.Is(err, ErrConnectionGone) {
			missing := fail(ReasonConnectionInvalid)
			missing.IsConnectionMissing = true
			return nil, missing
		}
		s.deps.Logger.WarnContext(ctx, "objectStorage: could not use the AWS connection",
			"appConnectionId", connection.ID, "error", err)
		if IsTemporary(err) {
			temporary := fail(ReasonTemporary)
			temporary.ConnectionName = connection.Name
			return nil, temporary
		}
		invalid := fail(ReasonConnectionInvalid)
		invalid.ConnectionName, invalid.Cause = connection.Name, customerFacingCause(err)
		return nil, invalid
	}

	return &Location{
		service: s, bucket: s.deps.OpenBucket(storage.Region, storage.Bucket, &credentials),
		storageType: StorageExternal, bucketName: storage.Bucket, region: storage.Region,
		prefix: storage.KeyPrefix, orgID: orgID,
	}, nil
}

// customerFacingCause keeps the message of an error AWS or our own validation wrote for the
// customer, and hides anything else.
func customerFacingCause(err error) string {
	var badRequest *errutil.Error
	if errors.As(err, &badRequest) && badRequest.Status == http.StatusBadRequest {
		return badRequest.Message
	}
	if failure := inspect(err); failure.code != "" {
		return failure.message
	}
	return "Infisical could not load its credentials"
}

func (l *Location) wrap(err error, step Step) error {
	return Wrap(err, Call{StorageType: l.storageType, Bucket: l.bucketName, Region: l.region, Step: step})
}

func (l *Location) isDefault() bool { return l.storageType == StorageDefault }

// NamespaceStore is one namespace's part of an org's product folder.
type NamespaceStore struct {
	location      *Location
	namespace     Namespace
	productFolder string
}

// Namespace opens a registered namespace.
func (l *Location) Namespace(namespace Namespace) (*NamespaceStore, error) {
	l.service.mu.Lock()
	registered, ok := l.service.namespaces[namespace.ID]
	l.service.mu.Unlock()
	if !ok || registered.Path != namespace.Path || registered.Product != namespace.Product {
		return nil, fmt.Errorf("Storage namespace %q was used without being registered", namespace.ID) //nolint:staticcheck // TS message
	}
	productFolder, err := ProductFolder(l.prefix, l.orgID, namespace.Product)
	if err != nil {
		return nil, err
	}
	return &NamespaceStore{location: l, namespace: namespace, productFolder: productFolder}, nil
}

// CheckListAccess fails unless the product folder can be listed.
func (n *NamespaceStore) CheckListAccess(ctx context.Context) error {
	if err := n.location.bucket.CheckListAccess(ctx, n.productFolder); err != nil {
		return n.location.wrap(err, StepList)
	}
	return nil
}

// Check is run when a customer saves their bucket: it lists the product folder, then writes a
// test file there.
func (n *NamespaceStore) Check(ctx context.Context) error {
	if n.location.isDefault() {
		return errors.New("Only external storage is checked on save") //nolint:staticcheck // TS message
	}
	if err := n.CheckListAccess(ctx); err != nil {
		return err
	}
	if err := n.location.bucket.WriteTestObject(ctx, n.productFolder+".check", ""); err != nil {
		return n.location.wrap(err, StepWrite)
	}
	return nil
}

// PresignCORSProbe signs a download the browser attempts to find out whether the customer's
// bucket allows it.
func (n *NamespaceStore) PresignCORSProbe(ctx context.Context, expires time.Duration) (string, error) {
	if n.location.isDefault() {
		return "", errors.New("Only external storage has a CORS probe") //nolint:staticcheck // TS message
	}
	link, err := n.location.bucket.PresignGet(ctx, n.productFolder+".cors-probe", expires)
	if err != nil {
		return "", n.location.wrap(err, "")
	}
	return link, nil
}

// Folder is one folder of a namespace, with its ids filled in.
type Folder struct {
	location *Location
	prefix   string
}

// Folder fills in the namespace's ids.
func (n *NamespaceStore) Folder(ids map[string]string) (*Folder, error) {
	prefix, err := n.namespace.Folder(n.productFolder, ids)
	if err != nil {
		return nil, err
	}
	return &Folder{location: n.location, prefix: prefix}, nil
}

// Prefix is the folder's key prefix, ending in a slash.
func (f *Folder) Prefix() string { return f.prefix }

// Upload describes a file a client is about to upload through a signed link.
type Upload struct {
	Name         string
	Bytes        int64
	SHA256Base64 string
	Expires      time.Duration
	// RetentionDays is how long default storage keeps the file; zero means 30.
	RetentionDays int
}

// SignedUpload is where the client uploads to.
type SignedUpload struct {
	Key string
	URL string
}

// PresignPut signs an upload link. In default storage on cloud the upload counts against the
// org's daily cap, and is refused with a 429 once the cap is reached.
func (f *Folder) PresignPut(ctx context.Context, upload Upload) (*SignedUpload, error) {
	key, err := ObjectKey(f.prefix, upload.Name)
	if err != nil {
		return nil, err
	}
	link, err := f.location.bucket.PresignCreateOnlyPut(ctx, PresignedPut{
		Key: key, ContentLength: upload.Bytes, SHA256Base64: upload.SHA256Base64, Expires: upload.Expires,
		Tagging: f.location.retentionTag(ctx, upload.RetentionDays),
	})
	if err != nil {
		return nil, f.location.wrap(err, "")
	}
	if err := f.location.admit(ctx, upload.Bytes, max(upload.Bytes, minCountedBytes)); err != nil {
		return nil, err
	}
	f.location.observe(UploadAdmitted, upload.Bytes)
	return &SignedUpload{Key: key, URL: link}, nil
}

// StoredFile describes a file the server is storing itself.
type StoredFile struct {
	Name          string
	Body          []byte
	SHA256Base64  string
	RetentionDays int
}

// PutCreateOnly stores a file unless one of that name exists, which it reports as alreadyStored.
func (f *Folder) PutCreateOnly(ctx context.Context, file StoredFile) (key string, alreadyStored bool, err error) {
	key, err = ObjectKey(f.prefix, file.Name)
	if err != nil {
		return "", false, err
	}
	size := int64(len(file.Body))
	if err := f.location.admit(ctx, size, size); err != nil {
		return "", false, err
	}
	alreadyStored, err = f.location.bucket.PutCreateOnly(ctx, CreateOnlyPut{
		Key: key, Body: file.Body, SHA256Base64: file.SHA256Base64,
		Tagging: f.location.retentionTag(ctx, file.RetentionDays),
	})
	if err != nil {
		return "", false, f.location.wrap(err, StepWrite)
	}
	f.location.observe(UploadAdmitted, size)
	return key, alreadyStored, nil
}

// List returns one page of the folder's objects after startAfter (empty for the first page).
func (f *Folder) List(ctx context.Context, startAfter string, maxKeys int) (Page, error) {
	page, err := f.location.bucket.ListPage(ctx, f.prefix, startAfter, maxKeys)
	if err != nil {
		return Page{}, f.location.wrap(err, StepList)
	}
	return page, nil
}

// PresignGet signs a download link for a key of this folder.
func (f *Folder) PresignGet(ctx context.Context, key string, expires time.Duration) (string, error) {
	if !strings.HasPrefix(key, f.prefix) {
		return "", errors.New("Refusing to sign a link outside the folder") //nolint:staticcheck // TS message
	}
	link, err := f.location.bucket.PresignGet(ctx, key, expires)
	if err != nil {
		return "", f.location.wrap(err, "")
	}
	return link, nil
}

func (l *Location) observe(outcome UploadOutcome, bytes int64) {
	if l.service.deps.ObserveUpload != nil {
		l.service.deps.ObserveUpload(l.storageType, outcome, bytes)
	}
}

// retentionTag is the tag default storage's lifecycle rules expire files by. A customer's bucket
// has its own rules, so its files get none.
func (l *Location) retentionTag(ctx context.Context, retentionDays int) string {
	if !l.isDefault() {
		return ""
	}
	return l.service.retentionTag(ctx, retentionDays)
}

func (s *Service) retentionTag(ctx context.Context, retentionDays int) string {
	if retentionDays < 0 {
		s.deps.Logger.WarnContext(ctx, "objectStorage: retention days isn't a positive whole number, using 30",
			"retentionDays", retentionDays)
	}
	if retentionDays < 1 {
		retentionDays = defaultRetentionDays
	}
	return fmt.Sprintf("retention=%dd", retentionDays)
}

// admit counts bytes against the org's daily cap. The cap protects the cloud instance's bucket
// only, and fails open: an upload is never refused because Redis is slow or down.
func (l *Location) admit(ctx context.Context, bytes, counted int64) error {
	if !l.isDefault() || !l.service.deps.IsCloud {
		return nil
	}
	if err := l.service.admitDailyBytes(ctx, l.orgID, counted); err != nil {
		l.observe(UploadCapped, bytes)
		return err
	}
	return nil
}

func (s *Service) admitDailyBytes(ctx context.Context, orgID string, counted int64) error {
	day := s.deps.Now().UTC().Format(time.DateOnly)

	checkCtx, cancel := context.WithTimeout(ctx, dailyCapCheckTimeout)
	defer cancel()
	total, err := s.deps.Counter.IncrementByIfUnderLimitWithFixedExpiry(
		checkCtx, keystore.PrefixObjectStorageDailyBytes(orgID, day), counted, dailyBytesCap, dailyCounterTTL)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if errors.Is(err, context.DeadlineExceeded) {
			s.deps.Logger.WarnContext(ctx, "objectStorage: the daily cap check timed out, allowing the upload", "orgId", orgID)
			return nil
		}
		s.deps.Logger.WarnContext(ctx, "objectStorage: could not count the upload against the daily cap, allowing it",
			"orgId", orgID, "error", err)
		return nil
	}
	if total != keystore.Rejected {
		return nil
	}

	s.mu.Lock()
	firstToday := s.capWarnedOn[orgID] != day
	if firstToday {
		for warnedOrg, warnedDay := range s.capWarnedOn {
			if warnedDay != day {
				delete(s.capWarnedOn, warnedOrg)
			}
		}
		s.capWarnedOn[orgID] = day
	}
	s.mu.Unlock()
	if firstToday {
		s.deps.Logger.WarnContext(ctx, "objectStorage: organization reached its daily upload cap", "orgId", orgID, "day", day)
	}
	return errutil.DailyQuotaExceeded("This organization has uploaded as much as it can today. Uploads resume after 00:00 UTC.")
}

// CheckDefaultStorage runs at startup and logs what an operator must fix for default storage to
// work: nothing else reports a missing CORS rule or IAM permission before a user's upload fails.
func (s *Service) CheckDefaultStorage(ctx context.Context) {
	location := s.findDefault()
	if location == nil {
		return
	}
	folder := OrgsFolder(location.prefix)
	log := s.deps.Logger.With("bucket", location.bucketName, "region", location.region, "prefix", folder)

	if err := location.bucket.CheckListAccess(ctx, folder); err != nil {
		log.ErrorContext(ctx, "objectStorage: default storage can't be listed, so files can't be read", "error", err)
		return
	}
	writeErr := location.bucket.WriteTestObject(ctx, folder+".check", s.retentionTag(ctx, defaultRetentionDays))
	if writeErr != nil {
		log.ErrorContext(ctx, "objectStorage: default storage refused a tagged test write, so uploads will fail; grant s3:PutObject and s3:PutObjectTagging",
			"error", writeErr)
	}
	readable := writeErr == nil && s.checkReadAccess(ctx, log, location.bucket, folder+".check")
	browserReadable := s.checkBrowserAccess(ctx, log, location.bucket, folder+".cors-probe")
	if readable && browserReadable {
		log.InfoContext(ctx, "objectStorage: default storage is ready")
	}
}

func (s *Service) send(ctx context.Context, method, link string, header http.Header) (*http.Response, error) {
	ctx, cancel := context.WithTimeout(ctx, accessCheckTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, link, nil)
	if err != nil {
		return nil, err
	}
	for name, values := range header {
		req.Header[name] = values
	}
	res, err := s.deps.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	_ = res.Body.Close()
	return res, nil
}

func (s *Service) checkReadAccess(ctx context.Context, log *slog.Logger, bucket Bucket, key string) bool {
	link, err := bucket.PresignGet(ctx, key, accessCheckLinkExpiry)
	if err == nil {
		var res *http.Response
		if res, err = s.send(ctx, http.MethodGet, link, nil); err == nil {
			if res.StatusCode == http.StatusOK {
				return true
			}
			log.ErrorContext(ctx, "objectStorage: default storage refused to return its test file, so files can't be downloaded; grant s3:GetObject",
				"status", res.StatusCode)
			return false
		}
	}
	log.ErrorContext(ctx, "objectStorage: couldn't read back default storage's test file", "error", err)
	return false
}

// checkBrowserAccess sends the preflight a browser at the site's origin would send before a download.
func (s *Service) checkBrowserAccess(ctx context.Context, log *slog.Logger, bucket Bucket, key string) bool {
	if s.deps.SiteURL == "" {
		log.InfoContext(ctx, "objectStorage: SITE_URL isn't set, so default storage's CORS rule isn't checked")
		return true
	}
	site, err := url.Parse(s.deps.SiteURL)
	if err != nil {
		log.ErrorContext(ctx, "objectStorage: couldn't check default storage's CORS rule", "error", err)
		return false
	}
	origin := site.Scheme + "://" + site.Host

	link, err := bucket.PresignGet(ctx, key, accessCheckLinkExpiry)
	if err == nil {
		var target *url.URL
		if target, err = url.Parse(link); err == nil {
			target.RawQuery = ""
			var res *http.Response
			res, err = s.send(ctx, http.MethodOptions, target.String(), http.Header{
				"Origin": {origin}, "Access-Control-Request-Method": {http.MethodGet},
			})
			if err == nil {
				allowed := res.Header.Get("Access-Control-Allow-Origin")
				if res.StatusCode < 300 && (allowed == origin || allowed == "*") {
					return true
				}
				log.ErrorContext(ctx, "objectStorage: default storage doesn't allow browsers to download files; add the CORS rule from the setup guide",
					"origin", origin, "status", res.StatusCode)
				return false
			}
		}
	}
	log.ErrorContext(ctx, "objectStorage: couldn't check default storage's CORS rule", "error", err)
	return false
}
