package clients

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

// ExternalKmsRefusedErrorName is the `error` name of every use-time refusal, so API clients and alerts can tell
// "Azure refused the key" from a caller mistake. It clears once an admin fixes the key: the request does not change.
const ExternalKmsRefusedErrorName = "ExternalKmsRefused"

type azureFailureReason string

const (
	azureSecretExpired             azureFailureReason = "secret-expired"
	azureSecretInvalid             azureFailureReason = "secret-invalid"
	azureAppNotFound               azureFailureReason = "app-not-found"
	azureTenantNotFound            azureFailureReason = "tenant-not-found"
	azureCredentialRefused         azureFailureReason = "credential-refused"
	azureEntraThrottled            azureFailureReason = "entra-throttled"
	azureEntraUnavailable          azureFailureReason = "entra-unavailable"
	azureEntraUnreachable          azureFailureReason = "entra-unreachable"
	azureVaultTokenRejected        azureFailureReason = "vault-token-rejected"
	azureVaultFirewall             azureFailureReason = "vault-firewall"
	azureVaultPublicAccessDisabled azureFailureReason = "vault-public-access-disabled"
	azureVaultPermission           azureFailureReason = "vault-permission"
	azureVaultForbidden            azureFailureReason = "vault-forbidden"
	azureKeyNotFound               azureFailureReason = "key-not-found"
	azureKeyType                   azureFailureReason = "key-type"
	azureKeyManaged                azureFailureReason = "key-managed"
	azureKeyDisabled               azureFailureReason = "key-disabled"
	azureKeyOperations             azureFailureReason = "key-operations"
	azureKeyExpired                azureFailureReason = "key-expired"
	azureKeyNotYetValid            azureFailureReason = "key-not-yet-valid"
	azureVaultBadRequest           azureFailureReason = "vault-bad-request"
	azureVaultThrottled            azureFailureReason = "vault-throttled"
	azureVaultUnavailable          azureFailureReason = "vault-unavailable"
	azureVaultNotFound             azureFailureReason = "vault-not-found"
	azureVaultUnreachable          azureFailureReason = "vault-unreachable"
	azureVaultPrivateAddress       azureFailureReason = "vault-private-address"
	azureTimeout                   azureFailureReason = "timeout"
	azureUnexpectedResponse        azureFailureReason = "unexpected-response"
	azureUnexpected                azureFailureReason = "unexpected"
)

type azureFailureDetail struct {
	status int
	// Key Vault's error.code and error.innererror.code, or Entra's OAuth error and AADSTS code.
	code      string
	innerCode string
	// x-ms-request-id for Key Vault, trace_id for Entra: what Microsoft and the vault's own logs find the call by.
	requestID     string
	correlationID string
	// The provider's own sentence, already cut to one line and scrubbed of the credentials in use.
	upstreamMessage   string
	keyVersion        string
	keyExpiredAt      *time.Time
	retryAfterSeconds float64
}

// azureFailure is what went wrong talking to Azure, before it is worded for whoever is asking. It never leaves
// the client (toAzureDomainError words it) and never holds the request, which carries the token and the secret.
type azureFailure struct {
	reason azureFailureReason
	detail azureFailureDetail
	// Set once logged, so a failure the token cache keeps for a while is logged once.
	logged bool
}

func (f *azureFailure) Error() string {
	return fmt.Sprintf("Azure Key Vault KMS call failed [reason=%s]", f.reason)
}

func newAzureFailure(reason azureFailureReason) *azureFailure { return &azureFailure{reason: reason} }

// azureHTTPError is an answer from Entra or Key Vault with a status outside 2xx.
type azureHTTPError struct {
	status int
	header http.Header
	body   []byte
}

func (e *azureHTTPError) Error() string {
	return "azure answered with status " + strconv.Itoa(e.status)
}

type azureErrorContext struct {
	operation string // "validate", "wrap" or "unwrap"
	// Validation is asked for by an admin who typed these values, so it names them. Use is any project reader, and
	// can be reached with bytes a caller chose, so it names none of them.
	admin     bool
	vaultHost string
	keyName   string
	tenantID  string
	clientID  string
	kmsID     string
	// Set when an update is proven by opening a data key a project already holds.
	openingExistingProjectKey bool
}

const azureUpstreamMessageMaxLength = 300

var (
	azureControlCharacters = regexp.MustCompile(`[\x{00}-\x{1f}\x{7f}-\x{9f}]`)
	azureLineBreak         = regexp.MustCompile(`\r\n|\r|\n`)
	azureAadstsCode        = regexp.MustCompile(`AADSTS(\d+)`)
	azureIdentifier        = regexp.MustCompile(`^[0-9A-Za-z_.:-]{1,128}$`)
)

// scrubAzureText keeps one line, no control characters, capped, and without the credentials in use even if the
// provider echoed them.
func scrubAzureText(value any, secrets []string) string {
	text, ok := value.(string)
	if !ok {
		return ""
	}
	line := strings.TrimSpace(azureControlCharacters.ReplaceAllString(azureLineBreak.Split(text, 2)[0], " "))
	for _, secret := range secrets {
		if secret != "" {
			line = strings.ReplaceAll(line, secret, "[REDACTED]")
		}
	}
	if runes := []rune(line); len(runes) > azureUpstreamMessageMaxLength {
		return string(runes[:azureUpstreamMessageMaxLength]) + "..."
	}
	return line
}

// azureIdentifierOf keeps only what looks like a code or request ID: they are shown to any project reader and
// logged as they come, so never a sentence, and never a credential the provider repeated.
func azureIdentifierOf(value any, secrets []string) string {
	if text := scrubAzureText(value, secrets); azureIdentifier.MatchString(text) {
		return text
	}
	return ""
}

func azureRetryAfterSeconds(header http.Header) float64 {
	seconds, err := strconv.ParseFloat(strings.TrimSpace(header.Get("Retry-After")), 64)
	if err != nil || seconds <= 0 {
		return 0
	}
	return seconds
}

func isAzureNetworkTimeout(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func jsonObject(body []byte) map[string]any {
	var object map[string]any
	if err := json.Unmarshal(body, &object); err != nil || object == nil {
		return map[string]any{}
	}
	return object
}

// Entra answers that mean "this credential will keep being refused until someone changes it". Anything else it
// says (temporarily_unavailable, server_error, an error it adds later) counts as Entra being unavailable.
var (
	azureEntraRefusals = map[string]bool{
		"invalid_client": true, "unauthorized_client": true, "invalid_request": true, "invalid_grant": true,
		"invalid_resource": true, "invalid_scope": true, "access_denied": true,
	}
	azureEntraThrottlingCodes = map[string]bool{"50196": true, "90055": true}
	azureEntraTransientCodes  = map[string]bool{"90033": true, "50033": true, "90024": true}
	azureEntraReasonByCode    = map[string]azureFailureReason{
		"7000222": azureSecretExpired,
		"7000215": azureSecretInvalid,
		"700016":  azureAppNotFound,
		"90002":   azureTenantNotFound,
	}
)

func toEntraFailure(err error, secrets []string) *azureFailure {
	var failure *azureFailure
	if errors.As(err, &failure) {
		return failure
	}
	var answered *azureHTTPError
	if !errors.As(err, &answered) {
		if isAzureNetworkTimeout(err) {
			return newAzureFailure(azureTimeout)
		}
		return newAzureFailure(azureEntraUnreachable)
	}

	body := jsonObject(answered.body)
	description, _ := body["error_description"].(string)
	aadsts := ""
	if match := azureAadstsCode.FindStringSubmatch(description); match != nil {
		aadsts = match[1]
	}
	detail := azureFailureDetail{
		status:            answered.status,
		code:              azureIdentifierOf(body["error"], secrets),
		requestID:         azureIdentifierOf(body["trace_id"], secrets),
		correlationID:     azureIdentifierOf(body["correlation_id"], secrets),
		upstreamMessage:   scrubAzureText(description, secrets),
		retryAfterSeconds: azureRetryAfterSeconds(answered.header),
	}
	if aadsts != "" {
		detail.innerCode = "AADSTS" + aadsts
	}

	reason := azureEntraUnavailable
	switch {
	case answered.status == http.StatusTooManyRequests || azureEntraThrottlingCodes[aadsts]:
		reason = azureEntraThrottled
	case answered.status >= 500 || azureEntraTransientCodes[aadsts]:
		reason = azureEntraUnavailable
	case azureEntraReasonByCode[aadsts] != "":
		reason = azureEntraReasonByCode[aadsts]
	case azureEntraRefusals[detail.code]:
		reason = azureCredentialRefused
	}
	return &azureFailure{reason: reason, detail: detail}
}

var azureVaultReasonByInnerCode = map[string]azureFailureReason{
	"ForbiddenByFirewall":   azureVaultFirewall,
	"ForbiddenByConnection": azureVaultPublicAccessDisabled,
	"ForbiddenByRbac":       azureVaultPermission,
	"ForbiddenByPolicy":     azureVaultPermission,
	"AccessDenied":          azureVaultPermission,
	"KeyDisabled":           azureKeyDisabled,
	"KeyExpired":            azureKeyExpired,
	"KeyNotYetValid":        azureKeyNotYetValid,
	"KeyOperationForbidden": azureKeyOperations,
}

func azureVaultReasonOf(status int, innerCode string) azureFailureReason {
	switch {
	case status == http.StatusUnauthorized:
		return azureVaultTokenRejected
	case status == http.StatusForbidden:
		if reason, ok := azureVaultReasonByInnerCode[innerCode]; ok {
			return reason
		}
		return azureVaultForbidden
	case status == http.StatusNotFound:
		return azureKeyNotFound
	case status == http.StatusTooManyRequests:
		return azureVaultThrottled
	case status >= 500:
		return azureVaultUnavailable
	case status >= 400:
		return azureVaultBadRequest
	}
	return azureUnexpectedResponse
}

func toVaultFailure(err error, secrets []string, keyVersion string) *azureFailure {
	var failure *azureFailure
	if errors.As(err, &failure) {
		return failure
	}
	var answered *azureHTTPError
	if errors.As(err, &answered) {
		vaultError, _ := jsonObject(answered.body)["error"].(map[string]any)
		innerError, _ := vaultError["innererror"].(map[string]any)
		innerCode := azureIdentifierOf(innerError["code"], secrets)
		return &azureFailure{reason: azureVaultReasonOf(answered.status, innerCode), detail: azureFailureDetail{
			status:          answered.status,
			code:            azureIdentifierOf(vaultError["code"], secrets),
			innerCode:       innerCode,
			requestID:       azureIdentifierOf(answered.header.Get("x-ms-request-id"), secrets),
			upstreamMessage: scrubAzureText(vaultError["message"], secrets),
			keyVersion:      keyVersion,
		}}
	}

	reason := azureVaultUnreachable
	var dnsErr *net.DNSError
	switch {
	case errors.Is(err, egress.ErrBlocked):
		reason = azureVaultPrivateAddress
	case errors.As(err, &dnsErr) && dnsErr.IsNotFound:
		reason = azureVaultNotFound
	case errors.As(err, &dnsErr):
		reason = azureVaultUnreachable
	case isAzureNetworkTimeout(err):
		reason = azureTimeout
	}
	return &azureFailure{reason: reason, detail: azureFailureDetail{keyVersion: keyVersion}}
}

type azureWording struct {
	// Azure answered and will keep answering this until someone changes the configuration.
	refused bool
	// For the admin saving the configuration.
	admin func(ctx azureErrorContext, detail azureFailureDetail) string
	// For whoever reads or writes a secret: the cause, with no vault, key or app named.
	reader string
	// Who can fix it at use time: "" is an organization admin, else "instance-admin" or "waiting".
	fixedBy string
}

const azureRoleHint = "Assign it the Key Vault Crypto Service Encryption User role on the key or the vault, or the Wrap Key and Unwrap Key key permissions in the vault's access policy. A new role assignment can take several minutes to apply."

func azureKeyOf(ctx azureErrorContext, detail azureFailureDetail) string {
	if detail.keyVersion != "" {
		return fmt.Sprintf("version '%s' of key '%s'", detail.keyVersion, ctx.keyName)
	}
	return fmt.Sprintf("key '%s'", ctx.keyName)
}

// azureActionOf names the step from the failure: saving a configuration both wraps and unwraps, and only an
// unwrap names a version.
func azureActionOf(detail azureFailureDetail) string {
	if detail.keyVersion != "" {
		return "unwrap"
	}
	return "wrap"
}

func azureWordingOf(reason azureFailureReason) azureWording {
	type c = azureErrorContext
	type d = azureFailureDetail
	switch reason {
	case azureSecretExpired:
		return azureWording{refused: true, reader: "the client secret Infisical signs in to Azure with has expired", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("The client secret of Azure app '%s' has expired. Create a new client secret in Microsoft Entra ID and enter its value.", ctx.clientID)
		}}
	case azureSecretInvalid:
		return azureWording{refused: true, reader: "Microsoft Entra ID rejected the client secret Infisical signs in to Azure with", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Microsoft Entra ID rejected the client secret of Azure app '%s'. Enter the secret's value, not its secret ID.", ctx.clientID)
		}}
	case azureAppNotFound:
		return azureWording{refused: true, reader: "the Azure app Infisical signs in as was not found", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Azure app '%s' was not found in tenant '%s'. Check the client ID and the tenant ID.", ctx.clientID, ctx.tenantID)
		}}
	case azureTenantNotFound:
		return azureWording{refused: true, reader: "the Microsoft Entra ID tenant Infisical signs in to was not found", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Microsoft Entra ID tenant '%s' was not found. Check the tenant ID.", ctx.tenantID)
		}}
	case azureCredentialRefused:
		return azureWording{refused: true, reader: "Microsoft Entra ID refused to sign Infisical in", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Microsoft Entra ID refused to sign in Azure app '%s'.", ctx.clientID)
		}}
	case azureEntraThrottled:
		return azureWording{fixedBy: "waiting", reader: "Microsoft Entra ID is throttling Infisical's sign-ins", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Microsoft Entra ID is throttling sign-ins for Azure app '%s'. Wait a minute and try again.", ctx.clientID)
		}}
	case azureEntraUnavailable:
		return azureWording{fixedBy: "waiting", reader: "Microsoft Entra ID could not issue an access token", admin: func(c, d) string {
			return "Microsoft Entra ID could not issue an access token. Try again later."
		}}
	case azureEntraUnreachable:
		return azureWording{fixedBy: "waiting", reader: "Infisical could not reach Microsoft Entra ID", admin: func(c, d) string {
			return "Infisical could not reach Microsoft Entra ID to sign in. Try again later."
		}}
	case azureVaultTokenRejected:
		return azureWording{refused: true, reader: "Azure Key Vault rejected Infisical's access token", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Azure Key Vault '%s' rejected the access token of Azure app '%s'. Check that the vault belongs to tenant '%s'.", ctx.vaultHost, ctx.clientID, ctx.tenantID)
		}}
	case azureVaultFirewall:
		return azureWording{refused: true, reader: "the vault's firewall blocked Infisical", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("The firewall of Azure Key Vault '%s' blocked Infisical. Allow Infisical's IP addresses in the vault's networking settings.", ctx.vaultHost)
		}}
	case azureVaultPublicAccessDisabled:
		return azureWording{refused: true, reader: "public network access is disabled on the vault", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Public network access is disabled on Azure Key Vault '%s'. Infisical Cloud reaches a vault only through its public endpoint. A self-hosted instance can use the vault's private endpoint when EXTERNAL_KMS_ALLOW_INTERNAL_IP is true.", ctx.vaultHost)
		}}
	case azureVaultPermission:
		return azureWording{refused: true, reader: "the Azure app Infisical signs in as is not allowed to use the key", admin: func(ctx c, detail d) string {
			return fmt.Sprintf("Azure app '%s' is not allowed to %s with %s in Azure Key Vault '%s'. %s", ctx.clientID, azureActionOf(detail), azureKeyOf(ctx, detail), ctx.vaultHost, azureRoleHint)
		}}
	case azureVaultForbidden:
		return azureWording{refused: true, reader: "Azure Key Vault refused the request", admin: func(ctx c, detail d) string {
			return fmt.Sprintf("Azure Key Vault '%s' refused to %s with %s. Check that the key version is enabled and not expired, that the key allows the wrapKey and unwrapKey operations, that the vault's firewall allows Infisical, and that Azure app '%s' holds the Key Vault Crypto Service Encryption User role.", ctx.vaultHost, azureActionOf(detail), azureKeyOf(ctx, detail), ctx.clientID)
		}}
	case azureKeyNotFound:
		return azureWording{refused: true, reader: "the key, or the version of it that wrapped this project's key, was not found in the vault", admin: func(ctx c, detail d) string {
			return fmt.Sprintf("Azure Key Vault '%s' has no %s. Check the key name, and that the key was not deleted.", ctx.vaultHost, azureKeyOf(ctx, detail))
		}}
	case azureKeyType:
		return azureWording{refused: true, reader: "the key is not an RSA key", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Key '%s' in Azure Key Vault '%s' is not an RSA key. Use an RSA or RSA-HSM key of 2048 bits or more.", ctx.keyName, ctx.vaultHost)
		}}
	case azureKeyManaged:
		return azureWording{refused: true, reader: "the key belongs to a certificate", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Key '%s' in Azure Key Vault '%s' belongs to a certificate, which replaces it on renewal. Create a key for Infisical instead.", ctx.keyName, ctx.vaultHost)
		}}
	case azureKeyDisabled:
		return azureWording{refused: true, reader: "the key version is disabled", admin: func(ctx c, detail d) string {
			if detail.keyVersion != "" {
				return fmt.Sprintf("Version '%s' of key '%s' in Azure Key Vault '%s' is disabled. Enable that version.", detail.keyVersion, ctx.keyName, ctx.vaultHost)
			}
			return fmt.Sprintf("The current version of key '%s' in Azure Key Vault '%s' is disabled. Enable it, or create a new version.", ctx.keyName, ctx.vaultHost)
		}}
	case azureKeyOperations:
		return azureWording{refused: true, reader: "the key does not permit the wrapKey and unwrapKey operations", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Key '%s' in Azure Key Vault '%s' does not permit the wrapKey and unwrapKey operations. Add both to the key's permitted operations.", ctx.keyName, ctx.vaultHost)
		}}
	case azureKeyExpired:
		return azureWording{refused: true, reader: "the current version of the key has expired", admin: func(ctx c, detail d) string {
			on := ""
			if detail.keyExpiredAt != nil {
				on = " on " + detail.keyExpiredAt.UTC().Format("2006-01-02")
			}
			return fmt.Sprintf("The current version of key '%s' in Azure Key Vault '%s' expired%s, and Azure Key Vault does not wrap with an expired version. Create a new version of the key (rotate it), then try again.", ctx.keyName, ctx.vaultHost, on)
		}}
	case azureKeyNotYetValid:
		return azureWording{refused: true, reader: "the current version of the key is not active yet", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("The current version of key '%s' in Azure Key Vault '%s' is not active yet, and Azure Key Vault does not wrap with a version before its activation date. Set the activation date to now or earlier, or create a new version.", ctx.keyName, ctx.vaultHost)
		}}
	case azureVaultBadRequest:
		return azureWording{refused: true, reader: "Azure Key Vault rejected the request", admin: func(ctx c, detail d) string {
			if detail.keyVersion != "" {
				return fmt.Sprintf("Azure Key Vault '%s' could not unwrap with %s: that version did not wrap this data, so the vault may hold a different key under this name.", ctx.vaultHost, azureKeyOf(ctx, detail))
			}
			return fmt.Sprintf("Azure Key Vault '%s' rejected the request to wrap with %s.", ctx.vaultHost, azureKeyOf(ctx, detail))
		}}
	case azureVaultThrottled:
		return azureWording{fixedBy: "waiting", reader: "Azure Key Vault is throttling requests to the vault", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Azure Key Vault '%s' is throttling requests. Try again shortly.", ctx.vaultHost)
		}}
	case azureVaultUnavailable:
		return azureWording{fixedBy: "waiting", reader: "Azure Key Vault is unavailable", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Azure Key Vault '%s' is unavailable. Try again later.", ctx.vaultHost)
		}}
	case azureVaultNotFound:
		return azureWording{refused: true, reader: "the vault's address could not be found", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Azure Key Vault '%s' was not found. Check the vault name.", ctx.vaultHost)
		}}
	case azureVaultUnreachable:
		return azureWording{fixedBy: "waiting", reader: "Infisical could not reach the vault", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Infisical could not reach Azure Key Vault '%s'. Try again later.", ctx.vaultHost)
		}}
	case azureVaultPrivateAddress:
		return azureWording{refused: true, fixedBy: "instance-admin", reader: "the vault resolves to a private address, which this Infisical instance does not connect to", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Azure Key Vault '%s' resolves to a private address. Infisical Cloud can't reach a vault through a private endpoint. On a self-hosted instance, set EXTERNAL_KMS_ALLOW_INTERNAL_IP to true.", ctx.vaultHost)
		}}
	case azureTimeout:
		return azureWording{fixedBy: "waiting", reader: "Azure did not answer in time", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Azure did not answer in time for key '%s' in vault '%s'. Try again.", ctx.keyName, ctx.vaultHost)
		}}
	case azureUnexpectedResponse:
		return azureWording{fixedBy: "waiting", reader: "Azure Key Vault returned a response Infisical did not expect", admin: func(ctx c, _ d) string {
			return fmt.Sprintf("Azure Key Vault '%s' returned a response Infisical did not expect.", ctx.vaultHost)
		}}
	case azureUnexpected:
	}
	return azureWording{fixedBy: "waiting", reader: "the request to Azure failed", admin: func(ctx c, _ d) string {
		return fmt.Sprintf("Infisical could not use Azure Key Vault '%s'.", ctx.vaultHost)
	}}
}

func azureAdminMessage(failure *azureFailure, ctx azureErrorContext) string {
	parts := []string{azureWordingOf(failure.reason).admin(ctx, failure.detail)}
	// Only when it was the unwrap that failed: a refused sign-in has nothing to do with which vault holds the key.
	if ctx.openingExistingProjectKey && failure.detail.keyVersion != "" {
		parts = append(parts, "Infisical checked this by opening the key of a project that already uses this KMS, which this configuration must be able to do. If the vault changed, restore the original key into it from a backup.")
	}
	if failure.detail.upstreamMessage != "" {
		parts = append(parts, fmt.Sprintf(`Azure said: "%s"`, failure.detail.upstreamMessage))
	}
	return strings.Join(parts, " ")
}

func azureReaderMessage(failure *azureFailure, ctx azureErrorContext) string {
	wording := azureWordingOf(failure.reason)
	kms := "this project's external KMS"
	if ctx.kmsID != "" {
		kms = fmt.Sprintf("the external KMS with ID '%s'", ctx.kmsID)
	}
	fix := fmt.Sprintf("An organization admin must check %s under Organization Settings > Encryption.", kms)
	switch wording.fixedBy {
	case "instance-admin":
		fix = "An instance administrator must set EXTERNAL_KMS_ALLOW_INTERNAL_IP to true to use a vault's private endpoint."
	case "waiting":
		fix = fmt.Sprintf("Try again shortly. If it continues, an organization admin should check %s under Organization Settings > Encryption.", kms)
	}

	detail := failure.detail
	var facts []string
	if detail.code != "" {
		code := detail.code
		if detail.innerCode != "" {
			code += " / " + detail.innerCode
		}
		facts = append(facts, "Azure error "+code)
	}
	if detail.keyVersion != "" {
		facts = append(facts, "key version "+detail.keyVersion)
	}
	if detail.requestID != "" {
		facts = append(facts, "request ID "+detail.requestID)
	}
	action := "unwrap"
	if ctx.operation == "wrap" {
		action = "wrap"
	}
	message := fmt.Sprintf("Azure Key Vault could not %s this project's encryption key: %s. %s", action, wording.reader, fix)
	if len(facts) > 0 {
		message += " (" + strings.Join(facts, ", ") + ")"
	}
	return message
}

// azureScrubbedCause is what the log keeps. Never the caught error: it carries the token and the client secret.
func azureScrubbedCause(failure *azureFailure, ctx azureErrorContext) error {
	parts := []string{fmt.Sprintf("Azure Key Vault KMS %s failed", ctx.operation), fmt.Sprintf("[reason=%s]", failure.reason)}
	if failure.detail.status != 0 {
		parts = append(parts, fmt.Sprintf("[status=%d]", failure.detail.status))
	}
	if failure.detail.code != "" {
		parts = append(parts, fmt.Sprintf("[code=%s]", failure.detail.code))
	}
	if failure.detail.innerCode != "" {
		parts = append(parts, fmt.Sprintf("[innerCode=%s]", failure.detail.innerCode))
	}
	if failure.detail.requestID != "" {
		parts = append(parts, fmt.Sprintf("[requestId=%s]", failure.detail.requestID))
	}
	return errors.New(strings.Join(parts, " "))
}

// toAzureDomainError words a failure. A provider that answered and refused is the caller's to fix when the
// caller is configuring it (400) and a state that blocks a valid request when the caller is only using it (409,
// named ExternalKmsRefused). One that did not answer is a 500, or a 504 when it ran out of time. At use time a
// vault whose address no longer resolves counts as not answering: it resolved when the configuration was saved.
func toAzureDomainError(failure *azureFailure, ctx azureErrorContext) *errutil.Error {
	cause := azureScrubbedCause(failure, ctx)
	message := azureReaderMessage(failure, ctx)
	if ctx.admin {
		message = azureAdminMessage(failure, ctx)
	}
	refused := azureWordingOf(failure.reason).refused
	switch {
	case failure.reason == azureTimeout:
		return errutil.GatewayTimeout("%s", message).WithErr(cause)
	case ctx.admin && refused:
		return errutil.BadRequest("%s", message).WithErr(cause)
	case !ctx.admin && refused && failure.reason != azureVaultNotFound:
		return errutil.Conflict("%s", message).WithName(ExternalKmsRefusedErrorName).WithErr(cause)
	}
	return errutil.InternalServer("%s", message).WithErr(cause)
}

// How long the token cache answers with a sign-in failure instead of asking Entra again: a refused credential stays
// refused until someone saves another one, and a throttled tenant is not helped by one more request per secret read.
const (
	azureRefusedCredentialHold = 30 * time.Second
	azureThrottledDefaultHold  = 15 * time.Second
	azureThrottledMaxHold      = 60 * time.Second
)

// isRefusedAzureSignIn reports that Entra said this credential is no good. A token it issued earlier is not kept
// in use past that.
func isRefusedAzureSignIn(err error) bool {
	var failure *azureFailure
	if !errors.As(err, &failure) {
		return false
	}
	switch failure.reason { //nolint:exhaustive // only the held sign-in refusals matter
	case azureSecretExpired, azureSecretInvalid, azureAppNotFound, azureTenantNotFound, azureCredentialRefused:
		return true
	}
	return false
}

func azureSignInFailureHold(err error) time.Duration {
	var failure *azureFailure
	if !errors.As(err, &failure) {
		return 0
	}
	if isRefusedAzureSignIn(err) {
		return azureRefusedCredentialHold
	}
	if failure.reason == azureEntraThrottled {
		if retryAfter := time.Duration(failure.detail.retryAfterSeconds * float64(time.Second)); retryAfter > 0 {
			return min(retryAfter, azureThrottledMaxHold)
		}
		return azureThrottledDefaultHold
	}
	return 0
}
