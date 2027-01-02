package clients

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	"github.com/infisical/api/internal/platform/egress"
)

const (
	spiffeBundleTimeout  = 10 * time.Second
	maxSPIFFEBundleBytes = 1 << 20
)

// SPIFFEBundles fetches trust bundles from their HTTPS endpoints. Both paths connect through the
// egress policy, which checks the address the connection is actually made to.
type SPIFFEBundles struct {
	// HTTP reaches endpoints that present a publicly trusted certificate.
	HTTP *http.Client
	// Dial opens the connections of endpoints with a configured CA certificate.
	Dial func(ctx context.Context, network, address string) (net.Conn, error)
}

var _ service.SPIFFEBundles = (*SPIFFEBundles)(nil)

func (c *SPIFFEBundles) FetchBundle(ctx context.Context, endpointURL, caCert string) (string, error) {
	client := c.HTTP
	if caCert != "" {
		roots := x509.NewCertPool()
		if !roots.AppendCertsFromPEM([]byte(caCert)) {
			return "", errors.New("the configured CA certificate is not a PEM certificate")
		}
		client = &http.Client{Transport: &http.Transport{
			Proxy: nil, DialContext: c.Dial, TLSHandshakeTimeout: spiffeBundleTimeout,
			TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
		}}
	}
	ctx, cancel := context.WithTimeout(ctx, spiffeBundleTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpointURL, http.NoBody)
	if err != nil {
		return "", err
	}
	res, err := client.Do(req)
	if errors.Is(err, egress.ErrBlocked) || errors.Is(err, egress.ErrReserved) {
		return "", fmt.Errorf("%w: %w", service.ErrSPIFFEEndpointRefused, err)
	}
	if err != nil {
		return "", err
	}
	defer res.Body.Close() //nolint:errcheck // nothing to do about a failed close
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return "", fmt.Errorf("Request failed with status code %d", res.StatusCode) //nolint:staticcheck // the message matches the TS backend
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxSPIFFEBundleBytes+1))
	if err != nil {
		return "", err
	}
	if len(body) > maxSPIFFEBundleBytes {
		return "", fmt.Errorf("maxContentLength size of %d exceeded", maxSPIFFEBundleBytes)
	}
	return string(body), nil
}

// The key and cooldown are shared with pods of the TypeScript backend.
const spiffeKeyMissCooldown = 30 * time.Second

func spiffeKeyMissKey(configID uuid.UUID) string {
	return "spiffe-kid-miss-refresh:" + configID.String()
}

// SPIFFEKeyMissKeys is the part of the key store the cooldown uses.
type SPIFFEKeyMissKeys interface {
	SetItemWithExpiryNX(ctx context.Context, key string, expiry time.Duration, value string) (bool, error)
}

// SPIFFEKeyMisses lets one login per config and cooldown refetch a cached bundle that lacks the
// login's signing key.
type SPIFFEKeyMisses struct {
	Keys   SPIFFEKeyMissKeys
	Logger *slog.Logger
}

var _ service.SPIFFEKeyMisses = (*SPIFFEKeyMisses)(nil)

func (c *SPIFFEKeyMisses) ClaimRefresh(ctx context.Context, configID uuid.UUID) bool {
	claimed, err := c.Keys.SetItemWithExpiryNX(ctx, spiffeKeyMissKey(configID), spiffeKeyMissCooldown, "1")
	if err != nil {
		c.Logger.WarnContext(ctx, "SPIFFE auth: skipping kid-miss bundle refresh, keystore unavailable",
			slog.String("configId", configID.String()), slog.Any("error", err))
		return false
	}
	return claimed
}
