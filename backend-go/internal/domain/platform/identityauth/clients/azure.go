package clients

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const maxAzureKeysBytes = 1 << 20

// Azure verifies managed identity tokens against the signing keys a tenant publishes.
type Azure struct {
	HTTP *http.Client
}

type azureSigningKeys struct {
	Keys []struct {
		KeyID string   `json:"kid"`
		X5C   []string `json:"x5c"`
	} `json:"keys"`
}

// tokenError is the 403 the API answers for a token the JWT check refuses.
func tokenError(message string) error {
	return errutil.Forbidden("%s", message).WithName("TokenError")
}

func malformedTokenError() error {
	return tokenError("The provided access token is malformed. Please use a valid token or generate a new one and try again.")
}

func (c *Azure) signingKeys(ctx context.Context, tenantID string) (*azureSigningKeys, error) {
	endpoint := "https://login.microsoftonline.com/" + url.PathEscape(tenantID) + "/discovery/keys"
	fail := func(err error) (*azureSigningKeys, error) { //nolint:unparam // every caller returns its result directly
		return nil, errutil.InternalServer("Failed to fetch Azure signing keys").WithErrf("clients.Azure.signingKeys(%s): %w", endpoint, err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, http.NoBody)
	if err != nil {
		return fail(err)
	}
	res, err := c.HTTP.Do(req)
	if err != nil {
		return fail(err)
	}
	defer res.Body.Close() //nolint:errcheck // nothing to do about a failed close
	if res.StatusCode != http.StatusOK {
		return fail(errors.New(res.Status))
	}
	var keys azureSigningKeys
	if err := json.NewDecoder(io.LimitReader(res.Body, maxAzureKeysBytes)).Decode(&keys); err != nil {
		return fail(err)
	}
	return &keys, nil
}

func tokenHasAudienceWithoutTrailingSlash(claims jwt.MapClaims) bool {
	audiences, err := claims.GetAudience()
	if err != nil || len(audiences) == 0 {
		return false
	}
	return !strings.HasSuffix(audiences[0], "/")
}

func (c *Azure) VerifyToken(ctx context.Context, tenantID, resource, token string) (models.AzureCaller, error) {
	unverifiedClaims := jwt.MapClaims{}
	unverified, _, err := jwt.NewParser().ParseUnverified(token, unverifiedClaims)
	if err != nil {
		return models.AzureCaller{}, malformedTokenError()
	}
	kid, _ := unverified.Header["kid"].(string) //nolint:errcheck // a missing or mistyped value reads as empty

	keys, err := c.signingKeys(ctx, tenantID)
	if err != nil {
		return models.AzureCaller{}, err
	}
	var certPEM string
	for _, key := range keys.Keys {
		if key.KeyID == kid && len(key.X5C) > 0 {
			certPEM = "-----BEGIN CERTIFICATE-----\n" + key.X5C[0] + "\n-----END CERTIFICATE-----"
		}
	}
	if certPEM == "" {
		return models.AzureCaller{}, errutil.Unauthorized("Invalid signing key")
	}

	// A custom resource (https://management.azure.com&client_id=value, say) is issued with no
	// trailing slash on its audience, while the stored resource may have one.
	audience := resource
	if tokenHasAudienceWithoutTrailingSlash(unverifiedClaims) {
		audience = strings.TrimSuffix(resource, "/")
	}
	issuer := "https://sts.windows.net/" + tenantID + "/"

	var claims struct {
		jwt.RegisteredClaims
		TenantID string `json:"tid"`
		ObjectID string `json:"oid"`
	}
	_, err = jwt.ParseWithClaims(token, &claims, func(*jwt.Token) (any, error) { return rsaKeyOfCertificate(certPEM) },
		jwt.WithValidMethods([]string{"RS256", "RS384", "RS512", "PS256", "PS384", "PS512"}),
		jwt.WithAudience(audience), jwt.WithIssuer(issuer))
	if err != nil {
		return models.AzureCaller{}, azureTokenRefusal(err, audience, issuer)
	}
	return models.AzureCaller{TenantID: claims.TenantID, ObjectID: claims.ObjectID}, nil
}

// azureTokenRefusal words a refusal the way the API always has, checking in the order the
// signature, validity window, audience and issuer are verified.
func azureTokenRefusal(err error, audience, issuer string) error {
	switch {
	case errors.Is(err, jwt.ErrTokenMalformed):
		return malformedTokenError()
	case errors.Is(err, jwt.ErrTokenSignatureInvalid) && strings.Contains(err.Error(), "signing method"):
		return tokenError("The access token is signed with an invalid algorithm. Please provide a valid token and try again.")
	case errors.Is(err, jwt.ErrTokenSignatureInvalid), errors.Is(err, jwt.ErrTokenUnverifiable):
		return tokenError("invalid signature")
	case errors.Is(err, jwt.ErrTokenNotValidYet):
		return tokenError("jwt not active")
	case errors.Is(err, jwt.ErrTokenExpired):
		return tokenError("Your token has expired. Please re-authenticate.")
	case errors.Is(err, jwt.ErrTokenInvalidAudience):
		return tokenError("jwt audience invalid. expected: " + audience)
	case errors.Is(err, jwt.ErrTokenInvalidIssuer):
		return tokenError("jwt issuer invalid. expected: " + issuer)
	default:
		return tokenError("invalid token")
	}
}
