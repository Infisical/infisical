package models

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// MaxSigningDataBytes is the most data one sign call accepts: a digest or a short message.
const MaxSigningDataBytes = 128

// ClientMetadata describes where a sign call came from, as the client reports it.
type ClientMetadata struct {
	Tool                   *string
	Hostname               *string
	Command                *string
	OsUsername             *string
	SigningApplicationHash *string
}

// SigningInput is one request to sign data with a signer's key.
type SigningInput struct {
	Data             []byte
	SigningAlgorithm string
	IsDigest         bool
	ClientMetadata   *ClientMetadata
	SourceIP         string
	ActorName        *string
}

// Validate refuses data larger than one sign call accepts.
func (in *SigningInput) Validate() error {
	if len(in.Data) > MaxSigningDataBytes {
		return errutil.BadRequest("Data exceeds maximum size of %d bytes", MaxSigningDataBytes)
	}
	return nil
}

// DataHash is the hex SHA-256 of the data, recorded instead of the data itself.
func (in *SigningInput) DataHash() string {
	sum := sha256.Sum256(in.Data)
	return hex.EncodeToString(sum[:])
}

// OperationMetadata is the client metadata recorded on the signing operation, with credentials removed from the
// command line.
func (in *SigningInput) OperationMetadata() []byte {
	meta := map[string]string{}
	if m := in.ClientMetadata; m != nil {
		put := func(key string, v *string) {
			if v != nil {
				meta[key] = *v
			}
		}
		put("tool", m.Tool)
		put("hostname", m.Hostname)
		put("osUsername", m.OsUsername)
		put("signingApplicationHash", m.SigningApplicationHash)
		if m.Command != nil {
			meta["command"] = *m.Command
			if *m.Command != "" {
				meta["command"] = RedactCommandCredentials(*m.Command)
			}
		}
	}
	if in.ClientMetadata == nil && in.SourceIP == "" {
		return nil
	}
	if in.SourceIP != "" {
		meta["sourceIp"] = in.SourceIP
	}
	raw, _ := json.Marshal(meta)
	return raw
}

// AssertCanSign refuses a signer that may not sign now: revoked, not active, without a certificate, or with an
// expired one.
func (d *Detail) AssertCanSign(now time.Time) error {
	s := d.Signer
	if err := s.AssertNotRevoked(d.CertificateStatus()); err != nil {
		return err
	}
	if s.Status() != StatusActive {
		return errutil.BadRequest("Signer '%s' is not active (status: %s)", s.Name(), s.Status())
	}
	if !s.HasCertificate() {
		return errutil.BadRequest("Signer '%s' has no certificate attached.", s.Name())
	}
	if d.Certificate.NotAfter != nil && now.After(*d.Certificate.NotAfter) {
		return errutil.BadRequest("Certificate for signer '%s' has expired", s.Name())
	}
	return nil
}

const (
	redactedValue        = "***"
	secretArgumentNames  = "storepass|keypass|passphrase|password|passwd|passin|passout|pass|pin|pw|p"
	secretNameSuffixes   = "password|passphrase|passwd"
	maxErrorMessageChars = 255
)

var (
	inlineSecretRE      = regexp.MustCompile(`(?i)((?:^|\s)[-/]{0,2}[A-Za-z0-9._:-]*(?:` + secretNameSuffixes + `)\s*=\s*)("[^"]*"|\S+)`)
	inlineNamedSecretRE = regexp.MustCompile(`(?i)((?:^|\s)[-/]{1,2}(?:` + secretArgumentNames + `)\s*=\s*)("[^"]*"|\S+)`)
	separatedSecretRE   = regexp.MustCompile(`(?i)((?:^|\s)[-/]{1,2}(?:` + secretArgumentNames + `|[A-Za-z0-9._:-]*(?:` + secretNameSuffixes + `))[ \t]+)("[^"]*"|[^-/\s]\S*)`)
	colonSecretRE       = regexp.MustCompile(`(?i)((?:^|\s)[-/]{1,2}(?:` + secretArgumentNames + `):)("[^"]*"|[^=\s]+)(\s|$)`)
)

// RedactCommandCredentials strips credential values out of a command line.
func RedactCommandCredentials(command string) string {
	for _, re := range []*regexp.Regexp{inlineSecretRE, inlineNamedSecretRE, separatedSecretRE} {
		command = re.ReplaceAllString(command, "${1}"+redactedValue)
	}
	return colonSecretRE.ReplaceAllString(command, "${1}"+redactedValue+"${3}")
}

// NewSigningOperation records one sign call's outcome; a failure keeps the first 255 characters of its error.
func NewSigningOperation(signer *Signer, actorType string, actorID uuid.UUID, in *SigningInput, signErr error, now time.Time) Operation {
	op := Operation{
		SignerID: signer.ID(), ProjectID: signer.ProjectID(), Status: OperationSuccess,
		SigningAlgorithm: in.SigningAlgorithm, DataHash: in.DataHash(), ActorType: actorType, ActorID: actorID,
		ActorName: in.ActorName, ClientMetadata: in.OperationMetadata(), CreatedAt: now,
	}
	if signErr != nil {
		op.Status = OperationFailed
		msg := []rune(signErr.Error())
		if len(msg) > maxErrorMessageChars {
			msg = msg[:maxErrorMessageChars]
		}
		text := string(msg)
		op.ErrorMessage = &text
	}
	return op
}
