package objectstorage

import (
	"fmt"
	"regexp"
	"strings"
)

const (
	envBucket          = "OBJECT_STORAGE_S3_BUCKET"
	envPrefix          = "OBJECT_STORAGE_S3_PREFIX"
	envRegion          = "OBJECT_STORAGE_S3_REGION"
	envAccessKeyID     = "OBJECT_STORAGE_S3_ACCESS_KEY_ID"
	envSecretAccessKey = "OBJECT_STORAGE_S3_SECRET_ACCESS_KEY"

	maxEnvPrefixLength      = 256
	maxAccessKeyIDLength    = 128
	maxSecretAccessKeyBytes = 256
)

// Any region-shaped name is accepted, so regions newer than this build work. A region that does
// not exist fails the startup bucket check, which logs it.
var regionPattern = regexp.MustCompile(`^[a-z]{2}(-gov)?-[a-z]+-\d+$`)

// DefaultStorageFromEnv reads the instance's own bucket from the OBJECT_STORAGE_S3_* variables.
// All are optional: it returns nil when no bucket is set. A half-set or malformed group is
// reported in issues, one line per variable, and must stop startup so a typo shows at deploy time
// rather than as uploads that never land.
func DefaultStorageFromEnv(getenv func(string) string) (storage *DefaultStorage, issues []string) {
	read := func(name string) string { return strings.TrimSpace(getenv(name)) }
	bucket, prefix, region := read(envBucket), read(envPrefix), read(envRegion)
	accessKeyID, secretAccessKey := read(envAccessKeyID), read(envSecretAccessKey)

	report := func(name, message string) { issues = append(issues, name+": "+message) }
	requireWith := func(presentName, present, missingName, missing string) {
		if present != "" && missing == "" {
			report(missingName, fmt.Sprintf("%s must be set when %s is set.", missingName, presentName))
		}
	}

	if bucket != "" {
		if _, err := ValidateBucketName(bucket); err != nil {
			report(envBucket, err.Error())
		} else if IsDirectoryBucket(bucket) {
			report(envBucket, "Must be a general purpose bucket, not a directory bucket")
		}
	}
	if _, err := ValidateKeyPrefix(prefix, maxEnvPrefixLength); err != nil {
		report(envPrefix, err.Error())
	}
	if region != "" && !regionPattern.MatchString(region) {
		report(envRegion, "Must be an AWS region, like us-east-1")
	}
	if utf16Length(accessKeyID) > maxAccessKeyIDLength {
		report(envAccessKeyID, fmt.Sprintf("String must contain at most %d character(s)", maxAccessKeyIDLength))
	}
	if utf16Length(secretAccessKey) > maxSecretAccessKeyBytes {
		report(envSecretAccessKey, fmt.Sprintf("String must contain at most %d character(s)", maxSecretAccessKeyBytes))
	}
	requireWith(envBucket, bucket, envRegion, region)
	requireWith(envRegion, region, envBucket, bucket)
	requireWith(envAccessKeyID, accessKeyID, envSecretAccessKey, secretAccessKey)
	requireWith(envSecretAccessKey, secretAccessKey, envAccessKeyID, accessKeyID)

	if len(issues) > 0 || bucket == "" {
		return nil, issues
	}
	storage = &DefaultStorage{Bucket: bucket, Region: region, Prefix: prefix, Credentials: nil}
	if accessKeyID != "" {
		storage.Credentials = &Credentials{AccessKeyID: accessKeyID, SecretAccessKey: secretAccessKey, SessionToken: ""}
	}
	return storage, nil
}
