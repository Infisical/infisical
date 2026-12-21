package slack

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"strconv"
	"time"
)

// SigningSecret is what suites pass as WORKFLOW_SLACK_SIGNING_SECRET so they can sign
// interactions the way Slack does.
const SigningSecret = "harness-slack-signing-secret"

// Interaction is a click or modal submission as Slack posts it: the form body plus the
// signing headers.
type Interaction struct {
	Body      string
	Timestamp string
	Signature string
}

// NewInteraction encodes payload like Slack does (a form with one JSON payload field) and
// signs it with secret.
func NewInteraction(secret string, payload any) (Interaction, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return Interaction{}, err
	}
	form := url.Values{"payload": {string(raw)}}.Encode()
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	return Interaction{Body: form, Timestamp: ts, Signature: Sign(secret, ts, form)}, nil
}

// Sign is Slack's v0 request signature: an HMAC-SHA256 of "v0:<timestamp>:<body>".
func Sign(secret, timestamp, body string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("v0:" + timestamp + ":" + body))
	return "v0=" + hex.EncodeToString(mac.Sum(nil))
}
