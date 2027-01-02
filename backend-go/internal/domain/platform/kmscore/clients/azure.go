package clients

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// Azure public cloud. Another cloud changes all three together, never one of them.
const (
	azureEntraAuthority  = "https://login.microsoftonline.com"
	azureVaultTokenScope = "https://vault.azure.net/.default"
	azureVaultAPIVersion = "7.4"

	// The only RSA algorithm Key Vault does not mark as not recommended. The stored blob format names it.
	azureWrapAlgorithm = "RSA-OAEP-256"
	// RSA-OAEP-256 with the smallest key a vault holds (2048 bits) takes 190 bytes. Only a 32-byte data key is wrapped.
	azureMaxPlaintextBytes  = 190
	azureMaxCiphertextBytes = 1024

	// Wraps and unwraps run wherever a project's key is needed, inside a caller's database transaction too, so
	// they give up early. Saving a configuration never runs in one and makes up to four calls.
	azureUseCallTimeout      = 5 * time.Second
	azureUseDeadline         = 6 * time.Second
	azureValidateCallTimeout = 10 * time.Second
	azureValidateDeadline    = 20 * time.Second
)

// azureClient is an Azure Key Vault key as an external KMS, over Key Vault's REST API: wrapkey and unwrapkey with
// RSA-OAEP-256, signed in as an Entra app with a client secret. What it stores for a wrapped key is
// models.AzureWrappedKey.
type azureClient struct {
	inputs    models.AzureInputs
	kmsID     string
	tokens    *azureTokenCache
	http      *http.Client
	vaultHost string
	tokenKey  string
	// The Entra authority and the vault origin; tests point them at a local server.
	entraAuthority string
	vaultOrigin    string
}

func newAzureClient(p *Providers, inputs models.AzureInputs, kmsID *uuid.UUID) (*azureClient, error) {
	// The access token works on every vault the app can reach, so it must only ever be sent to a Key Vault host.
	// The model already checks this; it is repeated here because this is the code that sends the token.
	if !models.IsValidAzureKeyVaultURL(inputs.VaultBaseURL) {
		return nil, errutil.BadRequest("Vault base URL must be an Azure Key Vault URL.")
	}
	parsed, err := url.Parse(inputs.VaultBaseURL)
	if err != nil {
		return nil, errutil.BadRequest("Vault base URL must be an Azure Key Vault URL.")
	}
	credential := inputs.Credential.Data
	client := &azureClient{
		inputs:         inputs,
		tokens:         p.azureTokenCache(),
		http:           p.Egress.HTTPClient(azureValidateCallTimeout),
		vaultHost:      strings.ToLower(parsed.Hostname()),
		tokenKey:       azureTokenKey(credential.TenantID, credential.ClientID, credential.ClientSecret, azureVaultTokenScope),
		entraAuthority: azureEntraAuthority,
	}
	client.vaultOrigin = "https://" + client.vaultHost
	if kmsID != nil {
		client.kmsID = kmsID.String()
	}
	return client, nil
}

// azureCall bounds one request to Azure.
type azureCall struct {
	ctx     context.Context //nolint:containedctx // the operation's deadline, shared by every request it makes
	timeout time.Duration
}

// ValidateConnection proves the configuration can wrap and unwrap, which is what every later use needs. Reading
// the key is only for a clearer refusal: an app allowed to wrap and unwrap but not to read the key is a valid setup.
func (c *azureClient) ValidateConnection(ctx context.Context) error {
	errCtx := azureErrorContext{operation: "validate", admin: true}
	return c.run(ctx, errCtx, azureValidateDeadline, azureValidateCallTimeout, func(call azureCall) error {
		accessToken, err := c.signIn(call, true)
		if err != nil {
			return err
		}
		keyExpiresAt, err := c.readKey(call, accessToken)
		if err != nil {
			return err
		}
		plaintext := make([]byte, 32)
		if _, err := rand.Read(plaintext); err != nil {
			return err
		}
		wrapped, err := c.wrap(call, plaintext, accessToken)
		if err != nil {
			// Azure says the version expired, not when. The date comes from the key as read, when it could be read.
			var failure *azureFailure
			if errors.As(err, &failure) && failure.reason == azureKeyExpired && keyExpiresAt != nil {
				detail := failure.detail
				detail.keyExpiredAt = keyExpiresAt
				return &azureFailure{reason: azureKeyExpired, detail: detail}
			}
			return err
		}
		unwrapped, err := c.unwrap(call, wrapped, accessToken)
		if err != nil {
			return err
		}
		if subtle.ConstantTimeCompare(plaintext, unwrapped) != 1 {
			return newAzureFailure(azureUnexpectedResponse)
		}
		return nil
	})
}

// ValidateUnwrap is for a configuration change on a key projects already use: what must keep working is opening
// the keys they hold, wrapped by versions that may since have expired, which Azure still unwraps with but no
// longer wraps with. One unwrap per key version among them: a vault restored from a backup holds only the
// versions that backup had.
func (c *azureClient) ValidateUnwrap(ctx context.Context, wrappedKeys [][]byte) error {
	var versions []string
	byVersion := map[string]*models.AzureWrappedKey{}
	for _, blob := range wrappedKeys {
		wrapped, err := models.AzureWrappedKeyFromBytes(blob)
		if err != nil {
			return err
		}
		if _, seen := byVersion[wrapped.KeyVersion]; !seen {
			versions = append(versions, wrapped.KeyVersion)
		}
		byVersion[wrapped.KeyVersion] = wrapped
	}
	errCtx := azureErrorContext{operation: "unwrap", admin: true, openingExistingProjectKey: true}
	return c.run(ctx, errCtx, azureValidateDeadline, azureValidateCallTimeout, func(call azureCall) error {
		accessToken, err := c.signIn(call, true)
		if err != nil {
			return err
		}
		// One deadline for every version, enough for the few a key has in use. Stops at the first the vault cannot open.
		for _, version := range versions {
			if _, err := c.unwrap(call, byVersion[version], accessToken); err != nil {
				return err
			}
		}
		return nil
	})
}

func (c *azureClient) Encrypt(ctx context.Context, plainText []byte) ([]byte, error) {
	if len(plainText) < 1 || len(plainText) > azureMaxPlaintextBytes {
		return nil, errutil.BadRequest("An Azure Key Vault key can wrap between 1 and %d bytes, and was given %d.", azureMaxPlaintextBytes, len(plainText))
	}
	var blob []byte
	err := c.run(ctx, azureErrorContext{operation: "wrap"}, azureUseDeadline, azureUseCallTimeout, func(call azureCall) error {
		accessToken, err := c.signIn(call, false)
		if err != nil {
			return err
		}
		wrapped, err := c.wrap(call, plainText, accessToken)
		if err != nil {
			return err
		}
		// Wrap and unwrap are separate permissions and separate key operations, and the caller discards every
		// other copy of this key once it has the blob. A blob that cannot be opened again must never be handed back.
		unwrapped, err := c.unwrap(call, wrapped, accessToken)
		if err != nil {
			return err
		}
		if subtle.ConstantTimeCompare(plainText, unwrapped) != 1 {
			return newAzureFailure(azureUnexpectedResponse)
		}
		blob = wrapped.Bytes()
		return nil
	})
	if err != nil {
		return nil, err
	}
	return blob, nil
}

func (c *azureClient) Decrypt(ctx context.Context, cipherText []byte) ([]byte, error) {
	wrapped, err := models.AzureWrappedKeyFromBytes(cipherText)
	if err != nil {
		return nil, err
	}
	var plaintext []byte
	err = c.run(ctx, azureErrorContext{operation: "unwrap"}, azureUseDeadline, azureUseCallTimeout, func(call azureCall) error {
		accessToken, err := c.signIn(call, false)
		if err != nil {
			return err
		}
		plaintext, err = c.unwrap(call, wrapped, accessToken)
		return err
	})
	if err != nil {
		return nil, err
	}
	return plaintext, nil
}

// Close has nothing to release: every request is one-shot over the shared HTTP transport.
func (c *azureClient) Close() error { return nil }

func (c *azureClient) signIn(call azureCall, fresh bool) (string, error) {
	requestToken := func() (azureTokenGrant, error) { return c.requestToken(call) }
	if fresh {
		return c.tokens.refresh(c.tokenKey, requestToken)
	}
	return c.tokens.get(c.tokenKey, requestToken)
}

func (c *azureClient) requestToken(call azureCall) (azureTokenGrant, error) {
	credential := c.inputs.Credential.Data
	form := url.Values{
		"grant_type":    {"client_credentials"},
		"scope":         {azureVaultTokenScope},
		"client_id":     {credential.ClientID},
		"client_secret": {credential.ClientSecret},
	}
	tokenURL := c.entraAuthority + "/" + url.PathEscape(credential.TenantID) + "/oauth2/v2.0/token"
	body, err := c.send(call, http.MethodPost, tokenURL, "application/x-www-form-urlencoded", []byte(form.Encode()), "")
	if err != nil {
		return azureTokenGrant{}, toEntraFailure(err, []string{credential.ClientSecret})
	}

	var response struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   any    `json:"expires_in"`
	}
	if err := json.Unmarshal(body, &response); err != nil || response.AccessToken == "" {
		return azureTokenGrant{}, newAzureFailure(azureEntraUnavailable)
	}
	// Entra sends the lifetime as a number; older endpoints send it as a string.
	var expiresIn float64
	switch value := response.ExpiresIn.(type) {
	case float64:
		expiresIn = value
	case string:
		expiresIn, err = strconv.ParseFloat(strings.TrimSpace(value), 64)
		if err != nil {
			return azureTokenGrant{}, newAzureFailure(azureEntraUnavailable)
		}
	default:
		return azureTokenGrant{}, newAzureFailure(azureEntraUnavailable)
	}
	return azureTokenGrant{accessToken: response.AccessToken, expiresInSeconds: expiresIn}, nil
}

var azureRsaKeyTypes = map[string]bool{"RSA": true, "RSA-HSM": true}

// readKey refuses a key that can never wrap, and returns when its current version expires, if it says.
func (c *azureClient) readKey(call azureCall, accessToken string) (*time.Time, error) {
	body, err := c.sendVault(call, http.MethodGet, c.keyURL(), nil, accessToken)
	if err != nil {
		failure := c.vaultFailure(err, accessToken, "")
		// Not allowed to read the key: the wrap and unwrap that follow decide.
		if failure.detail.status == http.StatusForbidden && failure.reason != azureVaultFirewall && failure.reason != azureVaultPublicAccessDisabled {
			return nil, nil //nolint:nilnil // no expiry known and no refusal
		}
		return nil, failure
	}

	var bundle struct {
		Key *struct {
			Kty    *string  `json:"kty"`
			KeyOps []string `json:"key_ops"`
		} `json:"key"`
		Attributes *struct {
			Enabled *bool    `json:"enabled"`
			Exp     *float64 `json:"exp"`
		} `json:"attributes"`
		Managed *bool `json:"managed"`
	}
	if err := json.Unmarshal(body, &bundle); err != nil {
		return nil, nil //nolint:nilnil,nilerr // a key bundle this code cannot read leaves the decision to wrap and unwrap
	}
	if bundle.Key != nil && bundle.Key.Kty != nil && *bundle.Key.Kty != "" && !azureRsaKeyTypes[*bundle.Key.Kty] {
		return nil, newAzureFailure(azureKeyType)
	}
	if bundle.Managed != nil && *bundle.Managed {
		return nil, newAzureFailure(azureKeyManaged)
	}
	if bundle.Attributes != nil && bundle.Attributes.Enabled != nil && !*bundle.Attributes.Enabled {
		return nil, newAzureFailure(azureKeyDisabled)
	}
	if bundle.Key != nil && bundle.Key.KeyOps != nil {
		canWrap, canUnwrap := false, false
		for _, op := range bundle.Key.KeyOps {
			canWrap = canWrap || op == "wrapKey"
			canUnwrap = canUnwrap || op == "unwrapKey"
		}
		if !canWrap || !canUnwrap {
			return nil, newAzureFailure(azureKeyOperations)
		}
	}
	if bundle.Attributes != nil && bundle.Attributes.Exp != nil && *bundle.Attributes.Exp != 0 {
		expiresAt := time.UnixMilli(int64(*bundle.Attributes.Exp * 1000))
		return &expiresAt, nil
	}
	return nil, nil //nolint:nilnil // no expiry known and no refusal
}

type azureKeyOperationResponse struct {
	Kid   string `json:"kid"`
	Value string `json:"value"`
}

func azureKeyOperationBody(value []byte) []byte {
	// Marshalling two strings cannot fail.
	body, _ := json.Marshal(map[string]string{"alg": azureWrapAlgorithm, "value": base64.RawURLEncoding.EncodeToString(value)}) //nolint:errchkjson // a map of strings always encodes
	return body
}

func decodeAzureBase64URL(value string) ([]byte, bool) {
	decoded, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(value, "="))
	return decoded, err == nil
}

// wrap asks without a version: Key Vault wraps with the key's current one and names it in the response. That
// name is stored with the ciphertext, because it is the only version that will ever unwrap it.
func (c *azureClient) wrap(call azureCall, plaintext []byte, accessToken string) (*models.AzureWrappedKey, error) {
	body, err := c.sendVault(call, http.MethodPost, c.keyURL()+"/wrapkey", azureKeyOperationBody(plaintext), accessToken)
	if err != nil {
		return nil, c.vaultFailure(err, accessToken, "")
	}
	var response azureKeyOperationResponse
	if err := json.Unmarshal(body, &response); err != nil || response.Value == "" {
		return nil, newAzureFailure(azureUnexpectedResponse)
	}
	keyVersion := c.keyVersionOf(response.Kid)
	ciphertext, ok := decodeAzureBase64URL(response.Value)
	if !ok || keyVersion == "" || len(ciphertext) < 1 || len(ciphertext) > azureMaxCiphertextBytes {
		return nil, newAzureFailure(azureUnexpectedResponse)
	}
	wrapped, err := models.NewAzureWrappedKey(keyVersion, ciphertext)
	if err != nil {
		return nil, newAzureFailure(azureUnexpectedResponse)
	}
	return wrapped, nil
}

func (c *azureClient) unwrap(call azureCall, wrapped *models.AzureWrappedKey, accessToken string) ([]byte, error) {
	unwrapURL := c.keyURL() + "/" + url.PathEscape(wrapped.KeyVersion) + "/unwrapkey"
	body, err := c.sendVault(call, http.MethodPost, unwrapURL, azureKeyOperationBody(wrapped.Ciphertext), accessToken)
	if err != nil {
		return nil, c.vaultFailure(err, accessToken, wrapped.KeyVersion)
	}
	unexpected := &azureFailure{reason: azureUnexpectedResponse, detail: azureFailureDetail{keyVersion: wrapped.KeyVersion}}
	var response azureKeyOperationResponse
	if err := json.Unmarshal(body, &response); err != nil || response.Value == "" {
		return nil, unexpected
	}
	plaintext, ok := decodeAzureBase64URL(response.Value)
	if !ok || len(plaintext) < 1 {
		return nil, unexpected
	}
	return plaintext, nil
}

// keyVersionOf takes the version from "https://<vault>/keys/<name>/<version>", and only if it names the
// configured vault and key. Never read from the key itself afterwards: a rotation in between would label the
// blob with the wrong version.
func (c *azureClient) keyVersionOf(kid string) string {
	if kid == "" {
		return ""
	}
	parsed, err := url.Parse(kid)
	if err != nil {
		return ""
	}
	segments := strings.Split(parsed.EscapedPath(), "/")
	if parsed.Scheme != "https" || !strings.EqualFold(parsed.Hostname(), c.vaultHost) || len(segments) != 4 {
		return ""
	}
	if segments[0] != "" || segments[1] != "keys" || !strings.EqualFold(segments[2], c.inputs.KeyName) {
		return ""
	}
	if !models.IsAzureKeyVersion(segments[3]) {
		return ""
	}
	return segments[3]
}

func (c *azureClient) keyURL() string {
	return c.vaultOrigin + "/keys/" + url.PathEscape(c.inputs.KeyName)
}

func (c *azureClient) sendVault(call azureCall, method, target string, body []byte, accessToken string) ([]byte, error) {
	return c.send(call, method, target+"?api-version="+azureVaultAPIVersion, "application/json", body, accessToken)
}

// send makes one more try for a dropped connection or a 5xx. Never for a 429: Key Vault and Entra count the
// retry against the same limit.
func (c *azureClient) send(call azureCall, method, target, contentType string, body []byte, accessToken string) ([]byte, error) {
	responseBody, err := c.sendOnce(call, method, target, contentType, body, accessToken)
	if err == nil || call.ctx.Err() != nil {
		return responseBody, err
	}
	var answered *azureHTTPError
	if errors.As(err, &answered) {
		if answered.status < http.StatusInternalServerError {
			return nil, err
		}
	} else if isAzureNetworkTimeout(err) {
		return nil, err
	}
	return c.sendOnce(call, method, target, contentType, body, accessToken)
}

func (c *azureClient) sendOnce(call azureCall, method, target, contentType string, body []byte, accessToken string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(call.ctx, call.timeout)
	defer cancel()

	var payload io.Reader
	if body != nil {
		payload = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, payload)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", contentType)
	}
	if accessToken != "" {
		req.Header.Set("Authorization", "Bearer "+accessToken)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = res.Body.Close() }()
	responseBody, err := io.ReadAll(res.Body)
	if err != nil {
		return nil, err
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return nil, &azureHTTPError{status: res.StatusCode, header: res.Header, body: responseBody}
	}
	return responseBody, nil
}

func (c *azureClient) vaultFailure(err error, accessToken, keyVersion string) *azureFailure {
	failure := toVaultFailure(err, []string{accessToken, c.inputs.Credential.Data.ClientSecret}, keyVersion)
	// A cached token the vault no longer takes is dropped, so the next call signs in again.
	var answered *azureHTTPError
	if errors.As(err, &answered) && answered.status == http.StatusUnauthorized {
		c.tokens.evict(c.tokenKey, accessToken)
	}
	return failure
}

// run gives the whole operation one deadline. Every failure leaves as a domain error worded for the audience.
func (c *azureClient) run(ctx context.Context, errCtx azureErrorContext, deadline, callTimeout time.Duration, work func(azureCall) error) error {
	ctx, cancel := context.WithTimeout(ctx, deadline)
	defer cancel()

	err := work(azureCall{ctx: ctx, timeout: callTimeout})
	if err == nil {
		return nil
	}
	var domainErr *errutil.Error
	var failure *azureFailure
	switch {
	case errors.As(err, &domainErr):
		return domainErr
	case ctx.Err() != nil:
		// Past the deadline whatever the abandoned request reported is beside the point.
		failure = newAzureFailure(azureTimeout)
	case !errors.As(err, &failure):
		failure = newAzureFailure(azureUnexpected)
	}

	credential := c.inputs.Credential.Data
	if !failure.logged {
		failure.logged = true
		// Safe fields only. The caught error holds the bearer token and the client secret, and is never logged.
		slog.WarnContext(ctx, "Azure Key Vault KMS call failed",
			"operation", errCtx.operation, "reason", string(failure.reason), "kmsId", c.kmsID,
			"vaultHost", c.vaultHost, "keyName", c.inputs.KeyName, "keyVersion", failure.detail.keyVersion,
			"status", failure.detail.status, "azureCode", failure.detail.code, "azureInnerCode", failure.detail.innerCode,
			"azureRequestId", failure.detail.requestID, "azureCorrelationId", failure.detail.correlationID,
			"azureMessage", failure.detail.upstreamMessage)
	}
	errCtx.vaultHost = c.vaultHost
	errCtx.keyName = c.inputs.KeyName
	errCtx.tenantID = credential.TenantID
	errCtx.clientID = credential.ClientID
	errCtx.kmsID = c.kmsID
	return toAzureDomainError(failure, errCtx)
}
