package models

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"fmt"
	"strconv"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// The gateway encrypts each recording chunk with a per-session AES-256-GCM key it receives when the
// session starts, and proves its uploads with a random token whose SHA-256 the session row keeps.
// KMS has no AAD parameter, so the wrapped key is sha256(wrap AAD) || key and unwrapping checks the
// prefix; the gateway builds the chunk AAD the same way, so both formats are a wire contract.
const (
	recordingAADVersion = "v1"
	sessionKeyBytes     = 32
	uploadTokenBytes    = 32
	gcmTagBytes         = 16
)

// Upload-token rejection names. The gateway gives up only on HashMismatch, and the chunk route
// writes its audit event for any of them, so names and message are a contract.
const (
	UploadTokenMissing             = "PamUploadTokenMissing"
	UploadTokenMalformedLength     = "PamUploadTokenMalformedLength"
	UploadTokenStoredHashMalformed = "PamUploadTokenStoredHashMalformed"
	UploadTokenHashMismatch        = "PamUploadTokenHashMismatch"
	UploadTokenInvalidMessage      = "Invalid upload token"
)

// RecordingSecrets are minted once per session. Key and UploadToken go to the gateway; the row keeps
// only the KMS-wrapped key and the token hash.
type RecordingSecrets struct {
	SessionKey      []byte
	UploadToken     []byte
	WrapPayload     []byte
	UploadTokenHash []byte
}

// NewRecordingSecrets generates a session key and upload token for the session.
func NewRecordingSecrets(projectID string, sessionID uuid.UUID) (RecordingSecrets, error) {
	key := make([]byte, sessionKeyBytes)
	token := make([]byte, uploadTokenBytes)
	if _, err := rand.Read(key); err != nil {
		return RecordingSecrets{}, fmt.Errorf("generate session key: %w", err)
	}
	if _, err := rand.Read(token); err != nil {
		return RecordingSecrets{}, fmt.Errorf("generate upload token: %w", err)
	}
	aad := wrapAAD(projectID, sessionID)
	hash := sha256.Sum256(token)
	return RecordingSecrets{
		SessionKey:      key,
		UploadToken:     token,
		WrapPayload:     append(aad[:], key...),
		UploadTokenHash: hash[:],
	}, nil
}

// UnwrapSessionKey checks the AAD prefix of a KMS-decrypted payload and returns the session key.
func UnwrapSessionKey(projectID string, sessionID uuid.UUID, payload []byte) ([]byte, error) {
	if len(payload) != sha256.Size+sessionKeyBytes {
		return nil, errutil.InternalServer("Encrypted session key has unexpected size")
	}
	expected := wrapAAD(projectID, sessionID)
	if subtle.ConstantTimeCompare(payload[:sha256.Size], expected[:]) != 1 {
		return nil, errutil.InternalServer("Session key AAD mismatch — refusing to unwrap")
	}
	return payload[sha256.Size:], nil
}

// VerifyUploadToken checks the base64 token a gateway presented against the stored hash.
func VerifyUploadToken(presentedBase64 string, storedHash []byte) error {
	if presentedBase64 == "" || len(storedHash) == 0 {
		return errutil.BadRequest("Gateway upload token missing or session not configured for chunked uploads").
			WithName(UploadTokenMissing)
	}
	presented := DecodeLenientBase64(presentedBase64)
	if len(presented) != uploadTokenBytes {
		return errutil.BadRequest(UploadTokenInvalidMessage).WithName(UploadTokenMalformedLength)
	}
	hash := sha256.Sum256(presented)
	if len(storedHash) != len(hash) {
		return errutil.BadRequest(UploadTokenInvalidMessage).WithName(UploadTokenStoredHashMalformed)
	}
	if subtle.ConstantTimeCompare(hash[:], storedHash) != 1 {
		return errutil.BadRequest(UploadTokenInvalidMessage).WithName(UploadTokenHashMismatch)
	}
	return nil
}

// ChunkLocation names the chunk a ciphertext belongs to; it is bound into the GCM AAD.
type ChunkLocation struct {
	ProjectID      string
	SessionID      uuid.UUID
	ChunkIndex     int
	StorageBackend StorageBackend
}

// DecryptChunk opens a chunk ciphertext (ciphertext || 16-byte tag) with the session key.
func DecryptChunk(sessionKey []byte, loc ChunkLocation, iv, ciphertext []byte) ([]byte, error) {
	if len(ciphertext) < gcmTagBytes {
		return nil, errutil.InternalServer("Recording chunk %d is too short to decrypt", loc.ChunkIndex)
	}
	gcm, err := newGCM(sessionKey, len(iv))
	if err != nil {
		return nil, err
	}
	aad := chunkAAD(loc)
	plain, err := gcm.Open(nil, iv, ciphertext, aad[:])
	if err != nil {
		return nil, fmt.Errorf("decrypt recording chunk %d: %w", loc.ChunkIndex, err)
	}
	return plain, nil
}

// EncryptChunk seals a chunk the way the gateway does. Tests use it to build fixtures.
func EncryptChunk(sessionKey []byte, loc ChunkLocation, iv, plaintext []byte) ([]byte, error) {
	gcm, err := newGCM(sessionKey, len(iv))
	if err != nil {
		return nil, err
	}
	aad := chunkAAD(loc)
	return gcm.Seal(nil, iv, plaintext, aad[:]), nil
}

func newGCM(key []byte, ivLen int) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("recording cipher: %w", err)
	}
	gcm, err := cipher.NewGCMWithNonceSize(block, ivLen)
	if err != nil {
		return nil, fmt.Errorf("recording cipher: %w", err)
	}
	return gcm, nil
}

func wrapAAD(projectID string, sessionID uuid.UUID) [sha256.Size]byte {
	return sha256.Sum256([]byte(projectID + "|" + sessionID.String() + "|" + recordingAADVersion))
}

func chunkAAD(loc ChunkLocation) [sha256.Size]byte {
	return sha256.Sum256([]byte(loc.ProjectID + "|" + loc.SessionID.String() + "|" +
		strconv.Itoa(loc.ChunkIndex) + "|" + string(loc.StorageBackend) + "|" + recordingAADVersion))
}

// DecodeLenientBase64 decodes the way Node's Buffer.from(s, "base64") does: both the standard and
// URL-safe alphabets, characters outside them skipped, decoding stopped at the first '='. The
// gateway's tokens were validated this way, so a stricter decoder would refuse tokens TS accepted.
func DecodeLenientBase64(s string) []byte {
	out := make([]byte, 0, len(s)*3/4)
	var acc uint32
	bits := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '=' {
			break
		}
		v, ok := base64Value(c)
		if !ok {
			continue
		}
		acc = acc<<6 | uint32(v)
		bits += 6
		if bits >= 8 {
			bits -= 8
			out = append(out, byte(acc>>uint(bits)))
		}
	}
	return out
}

func base64Value(c byte) (byte, bool) {
	switch {
	case c >= 'A' && c <= 'Z':
		return c - 'A', true
	case c >= 'a' && c <= 'z':
		return c - 'a' + 26, true
	case c >= '0' && c <= '9':
		return c - '0' + 52, true
	case c == '+' || c == '-':
		return 62, true
	case c == '/' || c == '_':
		return 63, true
	default:
		return 0, false
	}
}
