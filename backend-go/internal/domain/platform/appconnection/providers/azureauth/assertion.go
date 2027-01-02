package azureauth

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func certificateAssertion(creds models.Credentials, endpoint string) (string, error) {
	key, err := decodePEMOrBase64(creds.String("privateKey"))
	if err != nil {
		return "", invalidPrivateKey()
	}
	parsed, err := x509.ParsePKCS8PrivateKey(key)
	private, ok := parsed.(*rsa.PrivateKey)
	if err != nil || !ok {
		return "", invalidPrivateKey()
	}
	cert, err := decodePEMOrBase64(creds.String("certificateBody"))
	if err != nil {
		return "", errutil.BadRequest("Invalid certificate body")
	}
	thumbprint := sha1.Sum(cert)
	encode := base64.RawURLEncoding.EncodeToString
	header, err := json.Marshal(map[string]string{"typ": "JWT", "alg": "RS256", "x5t": encode(thumbprint[:])})
	if err != nil {
		return "", err
	}
	now := time.Now().Unix()
	id := creds.String("clientId")
	payload, err := json.Marshal(map[string]any{"aud": endpoint, "iss": id, "sub": id, "jti": uuid.NewString(), "nbf": now, "exp": now + 600})
	if err != nil {
		return "", err
	}
	input := encode(header) + "." + encode(payload)
	digest := sha256.Sum256([]byte(input))
	sig, err := rsa.SignPKCS1v15(rand.Reader, private, crypto.SHA256, digest[:])
	if err != nil {
		return "", invalidPrivateKey()
	}
	return input + "." + encode(sig), nil
}

func decodePEMOrBase64(value string) ([]byte, error) {
	if block, _ := pem.Decode([]byte(value)); block != nil {
		return block.Bytes, nil
	}
	return base64.StdEncoding.DecodeString(strings.Join(strings.Fields(value), ""))
}

func invalidPrivateKey() error {
	return errutil.BadRequest("Invalid private key format provided. Expected PEM format private key.")
}
