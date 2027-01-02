package clients

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
)

// maxOIDCKeysToTry bounds the keys a token without a key id is tried against, so a provider with
// more keys than this must send one.
const maxOIDCKeysToTry = 10

// OIDCProvider verifies ID tokens against the JWKS an OIDC provider's discovery document names.
type OIDCProvider struct {
	Keys *JWTKeys
}

func oidcRefusal(reasonCode, format string, args ...any) *service.JWTRefusal {
	return &service.JWTRefusal{ReasonCode: reasonCode, Message: fmt.Sprintf(format, args...)}
}

// Verify returns the claims of a token the provider signed for the bound issuer. A token it
// refuses is a *service.JWTRefusal.
func (p *OIDCProvider) Verify(ctx context.Context, in *service.OIDCVerifyInput) (map[string]any, error) {
	logger := p.Keys.Logger.With(slog.String("identityId", in.IdentityID))

	var discovery struct {
		JWKSURI string `json:"jwks_uri"`
	}
	if err := p.Keys.getJSON(ctx, in.DiscoveryURL+"/.well-known/openid-configuration", in.CACert, &discovery); err != nil {
		logger.ErrorContext(ctx, "OIDC discovery document fetch failed",
			slog.String("errorMessage", err.Error()), slog.String("discoveryUrl", sanitizedURL(in.DiscoveryURL)))
		return nil, oidcRefusal("discovery_document_fetch_failed",
			"Access denied: Failed to fetch OIDC discovery document from %s. %s", in.DiscoveryURL, err.Error())
	}
	if discovery.JWKSURI == "" {
		return nil, oidcRefusal("missing_jwks_uri",
			"Access denied: OIDC discovery document does not contain a jwks_uri. The identity provider may be misconfigured.")
	}

	unverified, _, err := jwt.NewParser().ParseUnverified(in.Token, jwt.MapClaims{})
	if err != nil {
		return nil, oidcRefusal("invalid_jwt", "Invalid JWT")
	}

	if keyID, _ := unverified.Header["kid"].(string); keyID != "" { //nolint:errcheck // a missing or mistyped value reads as empty
		key, err := p.Keys.signingKey(ctx, discovery.JWKSURI, in.CACert, keyID)
		if err != nil {
			logger.ErrorContext(ctx, "OIDC signing key retrieval failed", slog.String("errorMessage", err.Error()),
				slog.String("jwksUri", sanitizedURL(discovery.JWKSURI)), slog.String("kid", keyID))
			if errors.Is(err, errSigningKeyNotFound) {
				return nil, oidcRefusal("signing_key_not_found",
					"Access denied: Unable to verify JWT signature. The signing key '%s' was not found in the OIDC provider's JWKS endpoint. This may indicate an invalid token or misconfigured OIDC provider.", keyID)
			}
			return nil, oidcRefusal("signing_key_retrieval_failed", "Access denied: Failed to retrieve signing key from OIDC provider: %s", err.Error())
		}
		claims, message := verifyWithKeyAndIssuer(in.Token, key, in.BoundIssuer)
		if message != "" {
			logger.ErrorContext(ctx, "OIDC JWT verification failed", slog.String("errorMessage", message),
				slog.String("boundIssuer", in.BoundIssuer), slog.String("kid", keyID))
			return nil, oidcRefusal("jwt_verification_failed", "Access denied: %s", message)
		}
		return claims, nil
	}

	logger.WarnContext(ctx, "OIDC login without KID header")
	keys, err := p.Keys.signingKeys(ctx, discovery.JWKSURI, in.CACert)
	if err != nil {
		logger.ErrorContext(ctx, "OIDC signing keys retrieval failed",
			slog.String("errorMessage", err.Error()), slog.String("jwksUri", sanitizedURL(discovery.JWKSURI)))
		return nil, oidcRefusal("signing_keys_retrieval_failed", "Access denied: Failed to retrieve signing keys from OIDC provider: %s", err.Error())
	}
	if len(keys) > maxOIDCKeysToTry {
		return nil, oidcRefusal("too_many_signing_keys",
			"Access denied: OIDC provider has %d signing keys. Tokens must include 'kid' header when provider has more than %d keys.", len(keys), maxOIDCKeysToTry)
	}
	lastMessage := "Invalid token"
	for i := range keys {
		key, err := keys[i].publicKey()
		if err != nil {
			lastMessage = "invalid signature"
			continue
		}
		claims, message := verifyWithKeyAndIssuer(in.Token, key, in.BoundIssuer)
		if message == "" {
			return claims, nil
		}
		lastMessage = message
	}
	logger.ErrorContext(ctx, "OIDC JWT verification failed with all signing keys", slog.String("errorMessage", lastMessage),
		slog.String("boundIssuer", in.BoundIssuer), slog.Int("signingKeysCount", len(keys)))
	return nil, oidcRefusal("jwt_verification_failed", "Access denied: Unable to verify JWT signature with any available signing key. %s", lastMessage)
}
