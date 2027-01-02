package azureadcs

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/Azure/go-ntlmssp"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

type enrollmentClient struct {
	base     string
	username string
	password string
	http     *http.Client
	close    func()
}

func newClient(deps *registry.Deps, creds models.Credentials) (*enrollmentClient, error) {
	base := strings.TrimSuffix(creds.String("adcsUrl"), "/")
	parsed, err := url.Parse(base)
	if err != nil || parsed.Scheme != "https" || parsed.Hostname() == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, errutil.BadRequest("Invalid ADCS URL")
	}
	username := creds.String("username")
	if strings.Contains(username, `\`) {
		if strings.Count(username, `\`) != 1 {
			return nil, errutil.BadRequest(`Invalid domain\username format. Expected format: DOMAIN\username`)
		}
	} else if user, domain, ok := strings.Cut(username, "@"); ok {
		if user == "" || domain == "" || strings.Contains(domain, "@") {
			return nil, errutil.BadRequest("Invalid UPN format. Expected format: user@domain.com")
		}
		netbios, _, _ := strings.Cut(domain, ".")
		username = strings.ToUpper(netbios) + `\` + user
	}
	tlsConfig := &tls.Config{MinVersion: tls.VersionTLS12}
	if verify, ok := creds["sslRejectUnauthorized"].(bool); ok && !verify {
		tlsConfig.InsecureSkipVerify = true //nolint:gosec // Explicit connection setting for Web Enrollment servers with untrusted certificates.
	}
	if certificate := creds.String("sslCertificate"); certificate != "" && !tlsConfig.InsecureSkipVerify {
		roots := x509.NewCertPool()
		if !roots.AppendCertsFromPEM([]byte(certificate)) {
			return nil, errutil.BadRequest("Invalid ADCS SSL certificate")
		}
		tlsConfig.RootCAs = roots
	}
	// NTLM authenticates the HTTP connection. Never share a transport between credentials.
	transport := &http.Transport{DialContext: deps.Egress.Dialer().DialContext, TLSClientConfig: tlsConfig,
		MaxConnsPerHost: 1, MaxIdleConnsPerHost: 1, TLSHandshakeTimeout: 10 * time.Second}
	client := &http.Client{Transport: ntlmssp.Negotiator{RoundTripper: challengeTransport{transport}}, Timeout: 30 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
	return &enrollmentClient{base: base, username: username, password: creds.String("password"), http: client, close: transport.CloseIdleConnections}, nil
}

type challengeTransport struct{ next http.RoundTripper }

func (t challengeTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	res, err := t.next.RoundTrip(req)
	if err != nil || res.StatusCode != http.StatusUnauthorized {
		return res, err
	}
	// The initial 401 must release the connection before Negotiator sends its next message.
	n, err := io.Copy(io.Discard, io.LimitReader(res.Body, egress.DefaultMaxResponseBytes+1))
	closeErr := res.Body.Close()
	if err != nil {
		return nil, err
	}
	if closeErr != nil {
		return nil, closeErr
	}
	if n > egress.DefaultMaxResponseBytes {
		return nil, egress.ErrResponseTooLarge
	}
	res.Body = http.NoBody
	return res, nil
}

func (c *enrollmentClient) get(ctx context.Context, path string) (status int, body string, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.base+path, http.NoBody)
	if err != nil {
		return 0, "", err
	}
	req.SetBasicAuth(c.username, c.password)
	res, err := c.http.Do(req)
	if err != nil {
		return 0, "", err
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, egress.DefaultMaxResponseBytes+1))
	closeErr := res.Body.Close()
	if int64(len(data)) > egress.DefaultMaxResponseBytes {
		return res.StatusCode, "", egress.ErrResponseTooLarge
	}
	if err == nil {
		err = closeErr
	}
	return res.StatusCode, string(data), err
}

// TemplatePage fetches the Web Enrollment advanced request page, which lists the certificate templates the
// connection's account may enroll in.
func TemplatePage(ctx context.Context, deps *registry.Deps, creds models.Credentials) (status int, body string, err error) {
	client, err := newClient(deps, creds)
	if err != nil {
		return 0, "", err
	}
	defer client.close()
	return client.get(ctx, "/certsrv/certrqxt.asp")
}
