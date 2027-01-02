// Package handler exposes machine identities over HTTP.
// Spec: backend/src/domains/platform/machine-identities/ce/router.
package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// ClientCertificateHeaders names the headers a TLS-terminating proxy forwards the client certificate in.
type ClientCertificateHeaders struct {
	Leaf  string
	Chain string
}

// AccessTokenHandler serves the routes a token holder renews and revokes its own token with.
type AccessTokenHandler struct {
	tokens      *service.AccessTokens
	certHeaders ClientCertificateHeaders
}

func NewAccessTokenHandler(tokens *service.AccessTokens, certHeaders ClientCertificateHeaders) *AccessTokenHandler {
	return &AccessTokenHandler{tokens: tokens, certHeaders: certHeaders}
}

type (
	accessTokenReq struct {
		Body struct {
			AccessToken string `json:"accessToken" validate:"required"`
		}
	}
	// AccessTokenRes is the body of every route that issues an identity access token.
	AccessTokenRes struct {
		AccessToken       string `json:"accessToken"`
		ExpiresIn         int64  `json:"expiresIn"`
		AccessTokenMaxTTL int64  `json:"accessTokenMaxTTL"`
		TokenType         string `json:"tokenType"`
	}
	messageRes struct {
		Message string `json:"message"`
	}
)

// Register mounts the routes; the caller supplies the /api/v1/auth prefix.
func (h *AccessTokenHandler) Register(r *route.Router) {
	tags := []string{"Universal Auth"}

	route.Register(r, route.Route[accessTokenReq, AccessTokenRes]{
		Method: http.MethodPost, Path: "/token/renew",
		OperationID: "renewIdentityAccessToken", Tags: tags, Description: "Renew machine identity access token",
		RateLimit: route.WriteLimit,
		Handler: func(ctx context.Context, req *accessTokenReq) (*AccessTokenRes, error) {
			certificate := readClientCertificateHeader(route.Request(ctx).Header, h.certHeaders)
			renewed, err := h.tokens.Renew(ctx, strings.TrimSpace(req.Body.AccessToken), certificate)
			if err != nil {
				return nil, err
			}
			return &AccessTokenRes{
				AccessToken: renewed.AccessToken, ExpiresIn: renewed.ExpiresIn, AccessTokenMaxTTL: renewed.MaxTTL, TokenType: "Bearer",
			}, nil
		},
	})

	route.Register(r, route.Route[accessTokenReq, messageRes]{
		Method: http.MethodPost, Path: "/token/revoke",
		OperationID: "revokeIdentityAccessToken", Tags: tags, Description: "Revoke machine identity access token",
		RateLimit: route.WriteLimit,
		Handler: func(ctx context.Context, req *accessTokenReq) (*messageRes, error) {
			if _, err := h.tokens.Revoke(ctx, strings.TrimSpace(req.Body.AccessToken)); err != nil {
				return nil, err
			}
			return &messageRes{Message: "Successfully revoked access token"}, nil
		},
	})
}

var rfc9440ByteSequence = regexp.MustCompile(`^:([A-Za-z0-9+/]+={0,2}):$`)

// readClientCertificateHeader returns the forwarded client certificate. A proxy
// sends either a PEM (possibly URL-encoded), returned as is, or RFC 9440 byte
// sequences in the leaf and chain headers, returned as a PEM bundle.
func readClientCertificateHeader(headers http.Header, keys ClientCertificateHeaders) string {
	if keys.Leaf == "" {
		return ""
	}
	leaf := headers.Get(keys.Leaf)
	if !strings.HasPrefix(leaf, ":") {
		return leaf
	}
	items := []string{leaf}
	if keys.Chain != "" {
		if chain := headers.Get(keys.Chain); strings.TrimSpace(chain) != "" {
			items = append(items, strings.Split(chain, ",")...)
		}
	}
	pems := make([]string, len(items))
	for i, item := range items {
		match := rfc9440ByteSequence.FindStringSubmatch(strings.TrimSpace(item))
		if match == nil {
			return leaf
		}
		var lines []string
		for b64 := match[1]; b64 != ""; {
			n := min(64, len(b64))
			lines = append(lines, b64[:n])
			b64 = b64[n:]
		}
		pems[i] = "-----BEGIN CERTIFICATE-----\n" + strings.Join(lines, "\n") + "\n-----END CERTIFICATE-----"
	}
	return strings.Join(pems, "\n")
}
