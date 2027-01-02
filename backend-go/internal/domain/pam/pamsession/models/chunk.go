package models

import (
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// StorageBackend is where a recording chunk's ciphertext lives.
type StorageBackend string

const (
	StoragePostgres  StorageBackend = "postgres"
	StorageAWSS3     StorageBackend = "aws-s3"
	StorageAzureBlob StorageBackend = "azure-blob"
)

// StorageBackends lists every backend in the order the API reports them.
var StorageBackends = []StorageBackend{StoragePostgres, StorageAWSS3, StorageAzureBlob}

// IsExternal reports whether the ciphertext lives in object storage rather than inline.
func (b StorageBackend) IsExternal() bool {
	switch b {
	case StorageAWSS3, StorageAzureBlob:
		return true
	case StoragePostgres:
		return false
	default:
		return false
	}
}

// DisplayName is the storage's product name as users see it.
func (b StorageBackend) DisplayName() string {
	switch b {
	case StorageAWSS3:
		return "S3"
	case StorageAzureBlob:
		return "Azure Blob Storage"
	case StoragePostgres:
		return "Infisical"
	default:
		return string(b)
	}
}

const (
	// MaxChunkBytes bounds one chunk's ciphertext (PAM_RECORDING_MAX_CHUNK_BYTES).
	MaxChunkBytes int64 = 256 * 1024 * 1024
	// MaxPostgresBytesPerSession is the backstop that ends a session whose inline recording grew
	// beyond any real session (PAM_RECORDING_MAX_POSTGRES_BYTES_PER_SESSION).
	MaxPostgresBytesPerSession int64 = 10_000_000_000
	// MaxServerReadBytes bounds a chunk the server decrypts itself (activity export).
	MaxServerReadBytes int64 = 16 * 1024 * 1024
	// PresignedURLExpiry is how long a presigned PUT or GET stays valid.
	PresignedURLExpiry = 300 * time.Second

	sha256Bytes = 32
	gcmIVBytes  = 12
)

// Chunk is one encrypted slice of a session recording, as stored.
type Chunk struct {
	ID                        uuid.UUID
	SessionID                 uuid.UUID
	ChunkIndex                int
	StartElapsedMs            int64
	EndElapsedMs              int64
	StorageBackend            StorageBackend
	EncryptedEventsBlob       []byte
	ExternalChunkObjectKey    *string
	ChunkSizeBytes            *int64
	ExternalKeyframeObjectKey *string
	KeyframeSizeBytes         *int64
	CiphertextSHA256          []byte
	CiphertextBytes           int64
	IV                        []byte
	CreatedAt                 time.Time
}

// CheckChunkSize refuses a declared ciphertext size outside (0, MaxChunkBytes].
func CheckChunkSize(ciphertextBytes int64) error {
	if ciphertextBytes <= 0 || ciphertextBytes > MaxChunkBytes {
		return errutil.BadRequest("Chunk size out of range [bytes=%d, max=%d]", ciphertextBytes, MaxChunkBytes)
	}
	return nil
}

// CheckChunkDigestAndIV refuses a digest that is not SHA-256 or an IV that is not the AES-GCM size.
func CheckChunkDigestAndIV(sha []byte, iv []byte) error {
	if len(sha) != sha256Bytes {
		return errutil.BadRequest("ciphertextSha256 must be 32 bytes (sha256 digest)")
	}
	if len(iv) != gcmIVBytes {
		return errutil.BadRequest("iv must be 12 bytes (AES-GCM standard)")
	}
	return nil
}

// ExternalChunkObjectKey is where a chunk (or its keyframe) is stored in object storage.
func ExternalChunkObjectKey(prefix, projectID string, sessionID uuid.UUID, chunkIndex int, keyframe bool) string {
	name := fmt.Sprintf("chunk-%06d.json.enc", chunkIndex)
	if keyframe {
		name = fmt.Sprintf("chunk-%06d.keyframe.png.enc", chunkIndex)
	}
	return NormalizeKeyPrefix(prefix) + projectID + "/" + sessionID.String() + "/" + name
}

// NormalizeKeyPrefix strips leading and trailing slashes and ends a non-empty prefix with one.
func NormalizeKeyPrefix(prefix string) string {
	if prefix == "" {
		return ""
	}
	return strings.Trim(prefix, "/") + "/"
}
