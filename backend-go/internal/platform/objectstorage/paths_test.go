package objectstorage_test

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/objectstorage"
)

const orgID = "0b6a1f0e-5a0c-4a7e-9d2f-3a1b2c3d4e5f"

func ns(t *testing.T, id, path string) objectstorage.Namespace {
	t.Helper()
	namespace, err := objectstorage.DefineNamespace(id, "agent-vault", path)
	require.NoError(t, err)
	return namespace
}

func TestProductFolder_StartsWithPrefixAndOrg(t *testing.T) {
	folder, err := objectstorage.ProductFolder("infisical", orgID, "agent-vault")
	require.NoError(t, err)
	assert.Equal(t, "infisical/orgs/"+orgID+"/agent-vault/", folder)

	folder, err = objectstorage.ProductFolder("", orgID, "agent-vault")
	require.NoError(t, err)
	assert.Equal(t, "orgs/"+orgID+"/agent-vault/", folder)

	_, err = objectstorage.ProductFolder("", "../other-org", "agent-vault")
	require.Error(t, err)
}

func TestNamespaceFolder_FillsIDsAndRefusesMissingOrUnsafeOnes(t *testing.T) {
	logs := ns(t, "logs", "sessions/{sessionId}/logs/{file}")
	folder, err := logs.Folder("orgs/x/agent-vault/", map[string]string{"sessionId": "sess-1"})
	require.NoError(t, err)
	assert.Equal(t, "orgs/x/agent-vault/sessions/sess-1/logs/", folder)

	_, err = logs.Folder("orgs/x/agent-vault/", map[string]string{})
	require.ErrorContains(t, err, "Missing 'sessionId'")
	_, err = logs.Folder("orgs/x/agent-vault/", map[string]string{"sessionId": "a/b"})
	require.Error(t, err)
}

func TestCheckIDAndFileName(t *testing.T) {
	for _, id := range []string{"..", ".", "a/b", "", strings.Repeat("a", 129), "sess 1", "sess.1"} {
		require.Error(t, objectstorage.CheckID(id), "id %q", id)
	}
	for _, name := range []string{"..", ".", "a/b", "", strings.Repeat("a", 129)} {
		require.Error(t, objectstorage.CheckFileName(name), "name %q", name)
	}
	require.NoError(t, objectstorage.CheckFileName("8208694117999_abc.def.json.enc"))
	require.NoError(t, objectstorage.CheckID(strings.Repeat("a", 128)))
}

func TestObjectKey_RefusesKeysOver1024Bytes(t *testing.T) {
	_, err := objectstorage.ObjectKey(strings.Repeat("a/", 500), strings.Repeat("a", 100))
	require.ErrorContains(t, err, "longer than 1024 bytes")
	key, err := objectstorage.ObjectKey("orgs/x/", "a.json")
	require.NoError(t, err)
	assert.Equal(t, "orgs/x/a.json", key)
}

func TestDefineNamespace_PathShape(t *testing.T) {
	_, err := objectstorage.DefineNamespace("a", "agent-vault", "sessions/{sessionId}/logs")
	require.ErrorContains(t, err, "must end in /{file}")
	_, err = objectstorage.DefineNamespace("a", "agent-vault", "sessions/{session id}/logs/{file}")
	require.Error(t, err)
	_, err = objectstorage.DefineNamespace("a", "agent-vault", "{file}")
	require.Error(t, err)
}

func TestCheckNamespaces_WordsAndIDsTakeTurns(t *testing.T) {
	for _, path := range []string{"sessions/{sessionId}/logs/{file}", "monthly/{year}/{month}/{day}/{file}", "exports/{file}"} {
		require.NoError(t, objectstorage.CheckNamespaces([]objectstorage.Namespace{ns(t, "a", path)}), path)
	}
	for _, path := range []string{"requests/exports/{exportId}/{file}", "{sessionId}/logs/{file}", "sessions/{a}/{b}/logs/{file}", "{a}/{file}"} {
		require.Error(t, objectstorage.CheckNamespaces([]objectstorage.Namespace{ns(t, "a", path)}), path)
	}
}

func TestCheckNamespaces_LastWordIsOwnWithinAProduct(t *testing.T) {
	logs := ns(t, "logs", "sessions/{sessionId}/logs/{file}")
	err := objectstorage.CheckNamespaces([]objectstorage.Namespace{logs, ns(t, "other", "logs/{id}/x/{file}")})
	require.ErrorContains(t, err, "also uses")

	require.NoError(t, objectstorage.CheckNamespaces([]objectstorage.Namespace{logs, ns(t, "rec", "sessions/{sessionId}/recordings/{file}")}))

	pam, err := objectstorage.DefineNamespace("pam-logs", "pam", "logs/{file}")
	require.NoError(t, err)
	require.NoError(t, objectstorage.CheckNamespaces([]objectstorage.Namespace{logs, pam}))

	err = objectstorage.CheckNamespaces([]objectstorage.Namespace{ns(t, "a", "x/{file}"), ns(t, "a", "y/{file}")})
	require.ErrorContains(t, err, "registered twice")
}

func TestIsDirectoryBucket(t *testing.T) {
	assert.True(t, objectstorage.IsDirectoryBucket("logs--use1-az4--x-s3"))
	assert.False(t, objectstorage.IsDirectoryBucket("logs"))
}

func TestValidateBucketName(t *testing.T) {
	for _, name := range []string{"abc", "infisical-logs", " my.bucket-1 ", strings.Repeat("a", 63), "logs--x-s3"} {
		got, err := objectstorage.ValidateBucketName(name)
		if err != nil || got != strings.TrimSpace(name) {
			t.Errorf("objectstorage.ValidateBucketName(%q) = %q, %v", name, got, err)
		}
	}
	for _, name := range []string{"", "ab", "Not_A_Bucket", "-abc", "abc-", "UPPER", strings.Repeat("a", 64), "a/b"} {
		_, err := objectstorage.ValidateBucketName(name)
		if err == nil || err.Error() != "Must be 3 to 63 characters: lowercase letters, numbers, dots and hyphens, starting and ending with a letter or number" {
			t.Errorf("objectstorage.ValidateBucketName(%q) err = %v", name, err)
		}
	}
}

func TestValidateKeyPrefix(t *testing.T) {
	for _, prefix := range []string{"", "logs", "logs/agent-vault", " a/b ", "it's_(ok)!/v1.2"} {
		got, err := objectstorage.ValidateKeyPrefix(prefix, 256)
		if err != nil || got != strings.TrimSpace(prefix) {
			t.Errorf("objectstorage.ValidateKeyPrefix(%q) = %q, %v", prefix, got, err)
		}
	}
	rejected := map[string]string{
		strings.Repeat("a", 257): "May be at most 256 characters",
		"a b":                    "May only contain letters, numbers and ! - _ . ' ( ) /",
		"/logs":                  "Must be folder names separated by single slashes, with no slash at the start or end, like 'logs/agent-vault'",
		"logs/":                  "Must be folder names separated by single slashes, with no slash at the start or end, like 'logs/agent-vault'",
		"a//b":                   "Must be folder names separated by single slashes, with no slash at the start or end, like 'logs/agent-vault'",
		"a/../b":                 "May not use '.' or '..' as a folder name",
		".":                      "May not use '.' or '..' as a folder name",
	}
	for prefix, message := range rejected {
		_, err := objectstorage.ValidateKeyPrefix(prefix, 256)
		if err == nil || err.Error() != message {
			t.Errorf("objectstorage.ValidateKeyPrefix(%q) err = %v, want %q", prefix, err, message)
		}
	}
}
