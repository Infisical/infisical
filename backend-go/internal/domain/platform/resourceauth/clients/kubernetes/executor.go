// Package kubernetes talks to a Kubernetes API server for Kubernetes auth:
// the config-time reachability probe and the TokenReview of a presented
// service account token (clients/kubernetes and lib/credential-checks/kubernetes).
package kubernetes

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"syscall"
	"time"
)

const (
	tokenReviewTimeout = 10 * time.Second
	// A TokenReview response is a few KB; the largest part is the echoed token, itself capped at 8KB by the route
	// schema. Bounded so an operator-supplied host cannot make us buffer an arbitrary body.
	tokenReviewMaxResponseBytes = 64 * 1024
)

// Response is what an API server answered, whatever the status.
type Response struct {
	Status int
	Body   []byte
}

// Executor sends one request to a Kubernetes API server. It is the one shape
// for both routes there: straight out from Infisical, or tunnelled through a
// gateway (the gateway domain builds that one). Any status is a Response; a
// request that got no answer is a *RequestError.
type Executor func(ctx context.Context, method, path string, body any, headers map[string]string) (*Response, error)

// Target is an executor with the name error messages give its destination.
type Target struct {
	Executor Executor
	Name     string
}

// Failure is why a request got no usable answer.
type Failure string

const (
	FailureConnectionRefused Failure = "connection_refused"
	FailureHostNotFound      Failure = "host_not_found"
	FailureTimeout           Failure = "timeout"
	FailureSelfSignedCert    Failure = "self_signed_certificate"
	FailureInvalidCert       Failure = "invalid_certificate"
	FailureOther             Failure = "other"
)

// RequestError is a request that failed in transport, or, for an executor
// that treats error statuses as failures, was answered with one (Status > 0).
type RequestError struct {
	Failure    Failure
	Status     int
	StatusText string
	Body       []byte
	Err        error
}

func (e *RequestError) Error() string {
	if e.Err != nil {
		return e.Err.Error()
	}
	return fmt.Sprintf("request failed with status %d", e.Status)
}

func (e *RequestError) Unwrap() error { return e.Err }

func transportFailure(err error) *RequestError {
	failure := FailureOther
	var dnsErr *net.DNSError
	var unknownAuthority x509.UnknownAuthorityError
	var invalidCert x509.CertificateInvalidError
	var hostnameErr x509.HostnameError
	var netErr net.Error
	switch {
	case errors.Is(err, syscall.ECONNREFUSED):
		failure = FailureConnectionRefused
	case errors.As(err, &dnsErr) && dnsErr.IsNotFound:
		failure = FailureHostNotFound
	case errors.As(err, &unknownAuthority):
		failure = FailureInvalidCert
		if cert := unknownAuthority.Cert; cert != nil && bytes.Equal(cert.RawIssuer, cert.RawSubject) {
			failure = FailureSelfSignedCert
		}
	case errors.As(err, &invalidCert), errors.As(err, &hostnameErr):
		failure = FailureInvalidCert
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &netErr) && netErr.Timeout():
		failure = FailureTimeout
	}
	return &RequestError{Failure: failure, Err: err}
}

var schemePrefix = regexp.MustCompile(`^https?://`)

// withHostScheme adds https:// to a stored host that omits its scheme.
func withHostScheme(kubernetesHost string) string {
	if schemePrefix.MatchString(kubernetesHost) {
		return kubernetesHost
	}
	return "https://" + kubernetesHost
}

// DirectExecutor sends requests straight from Infisical to the host. Each
// request resolves the host, refuses a private or internal address, and
// connects to the addresses it validated, so a hostname that re-resolves to a
// private address between config time and login cannot be reached.
func (c *Client) DirectExecutor(kubernetesHost, caCertificate string, verifyTLSCertificate bool) Target {
	baseURL := withHostScheme(kubernetesHost)
	executor := func(ctx context.Context, method, path string, body any, headers map[string]string) (*Response, error) {
		ctx, cancel := context.WithTimeout(ctx, tokenReviewTimeout)
		defer cancel()

		target, err := url.Parse(baseURL)
		if err != nil {
			return nil, fmt.Errorf("parse Kubernetes host: %w", err)
		}
		pinned, err := c.hosts.resolvePublic(ctx, target)
		if err != nil {
			return nil, err
		}

		var payload io.Reader = http.NoBody
		if body != nil {
			encoded, err := json.Marshal(body)
			if err != nil {
				return nil, fmt.Errorf("encode request body: %w", err)
			}
			payload = bytes.NewReader(encoded)
		}
		req, err := http.NewRequestWithContext(ctx, strings.ToUpper(method), baseURL+path, payload)
		if err != nil {
			return nil, fmt.Errorf("build request: %w", err)
		}
		for name, value := range headers {
			req.Header.Set(name, value)
		}

		tlsConfig := &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: !verifyTLSCertificate} //nolint:gosec // the operator may turn verification off for a cluster with a private CA
		if caCertificate != "" {
			pool := x509.NewCertPool()
			pool.AppendCertsFromPEM([]byte(caCertificate))
			tlsConfig.RootCAs = pool
		}
		transport := &http.Transport{
			TLSClientConfig:   tlsConfig,
			DisableKeepAlives: true,
			DialContext:       pinnedDialer(pinned),
		}
		defer transport.CloseIdleConnections()

		res, err := c.roundTrip(transport, req)
		if err != nil {
			return nil, transportFailure(err)
		}
		defer func() { _ = res.Body.Close() }()
		raw, err := io.ReadAll(io.LimitReader(res.Body, tokenReviewMaxResponseBytes+1))
		if err != nil {
			return nil, transportFailure(err)
		}
		if len(raw) > tokenReviewMaxResponseBytes {
			return nil, &RequestError{Failure: FailureOther, Err: fmt.Errorf("maxContentLength size of %d exceeded", tokenReviewMaxResponseBytes)}
		}
		return &Response{Status: res.StatusCode, Body: raw}, nil
	}
	return Target{Executor: executor, Name: kubernetesHost}
}

// pinnedDialer connects to the validated addresses whatever the name resolves to now.
func pinnedDialer(addresses []net.IP) func(ctx context.Context, network, addr string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: tokenReviewTimeout}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		if len(addresses) == 0 {
			return dialer.DialContext(ctx, network, addr)
		}
		_, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		var lastErr error
		for _, ip := range addresses {
			conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if err == nil {
				return conn, nil
			}
			lastErr = err
		}
		return nil, lastErr
	}
}
