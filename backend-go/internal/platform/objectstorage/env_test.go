package objectstorage

import (
	"strings"
	"testing"
)

func envOf(values map[string]string) func(string) string {
	return func(name string) string { return values[name] }
}

func TestDefaultStorageFromEnv_NoBucketMeansNoDefaultStorage(t *testing.T) {
	storage, issues := DefaultStorageFromEnv(envOf(nil))
	if storage != nil || len(issues) != 0 {
		t.Errorf("storage = %+v, issues = %v", storage, issues)
	}
}

func TestDefaultStorageFromEnv_ReadsBucketAndCredentials(t *testing.T) {
	storage, issues := DefaultStorageFromEnv(envOf(map[string]string{
		"OBJECT_STORAGE_S3_BUCKET": "infisical-logs", "OBJECT_STORAGE_S3_REGION": "us-gov-west-1",
		"OBJECT_STORAGE_S3_PREFIX": " logs/agent-vault ",
	}))
	if len(issues) != 0 || storage == nil {
		t.Fatalf("storage = %+v, issues = %v", storage, issues)
	}
	if storage.Bucket != "infisical-logs" || storage.Region != "us-gov-west-1" || storage.Prefix != "logs/agent-vault" || storage.Credentials != nil {
		t.Errorf("storage = %+v", storage)
	}

	storage, issues = DefaultStorageFromEnv(envOf(map[string]string{
		"OBJECT_STORAGE_S3_BUCKET": "infisical-logs", "OBJECT_STORAGE_S3_REGION": "us-east-1",
		"OBJECT_STORAGE_S3_ACCESS_KEY_ID": "AKIAEXAMPLE", "OBJECT_STORAGE_S3_SECRET_ACCESS_KEY": "secret",
	}))
	if len(issues) != 0 || storage == nil || storage.Credentials == nil || storage.Credentials.AccessKeyID != "AKIAEXAMPLE" {
		t.Fatalf("storage = %+v, issues = %v", storage, issues)
	}
}

func TestDefaultStorageFromEnv_RejectsHalfSetAndMalformedGroups(t *testing.T) {
	valid := map[string]string{"OBJECT_STORAGE_S3_BUCKET": "infisical-logs", "OBJECT_STORAGE_S3_REGION": "us-east-1"}
	with := func(extra map[string]string) map[string]string {
		merged := map[string]string{}
		for name, value := range valid {
			merged[name] = value
		}
		for name, value := range extra {
			merged[name] = value
		}
		return merged
	}
	tests := []struct {
		env  map[string]string
		want string
	}{
		{map[string]string{"OBJECT_STORAGE_S3_BUCKET": "infisical-logs"}, "OBJECT_STORAGE_S3_REGION must be set when OBJECT_STORAGE_S3_BUCKET is set."},
		{map[string]string{"OBJECT_STORAGE_S3_REGION": "us-east-1"}, "OBJECT_STORAGE_S3_BUCKET must be set when OBJECT_STORAGE_S3_REGION is set."},
		{with(map[string]string{"OBJECT_STORAGE_S3_ACCESS_KEY_ID": "AKIAEXAMPLE"}), "OBJECT_STORAGE_S3_SECRET_ACCESS_KEY must be set"},
		{with(map[string]string{"OBJECT_STORAGE_S3_SECRET_ACCESS_KEY": "secret"}), "OBJECT_STORAGE_S3_ACCESS_KEY_ID must be set"},
		{with(map[string]string{"OBJECT_STORAGE_S3_REGION": "US-EAST-1"}), "Must be an AWS region, like us-east-1"},
		{with(map[string]string{"OBJECT_STORAGE_S3_BUCKET": "Not_A_Bucket"}), "Must be 3 to 63 characters"},
		{with(map[string]string{"OBJECT_STORAGE_S3_BUCKET": "logs--x-s3"}), "Must be a general purpose bucket, not a directory bucket"},
		{with(map[string]string{"OBJECT_STORAGE_S3_PREFIX": "/logs"}), "Must be folder names separated by single slashes"},
	}
	for _, tt := range tests {
		storage, issues := DefaultStorageFromEnv(envOf(tt.env))
		if storage != nil {
			t.Errorf("env %v: storage = %+v, want nil", tt.env, storage)
		}
		if !strings.Contains(strings.Join(issues, "\n"), tt.want) {
			t.Errorf("env %v: issues = %v, want one containing %q", tt.env, issues, tt.want)
		}
	}
}
