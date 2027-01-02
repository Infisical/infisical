package service

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	panOSDefaultPort    = 443
	panOSRequestTimeout = 60 * time.Second
	panOSLocalhostEntry = "entry[@name='localhost.localdomain']"
)

type paloAltoCredentials struct {
	Hostname              string `json:"hostname"`
	Port                  *int   `json:"port"`
	Username              string `json:"username"`
	Password              string `json:"password"`
	SSLCertificate        string `json:"sslCertificate"`
	SSLRejectUnauthorized *bool  `json:"sslRejectUnauthorized"`
}

// panOSAPIError is a refusal PAN-OS itself reported, whose message is shown as is.
type panOSAPIError struct{ message string }

func (e *panOSAPIError) Error() string { return e.message }

type panOSEntry struct {
	Name       string    `xml:"name,attr"`
	PrivateKey *struct{} `xml:"private-key"`
}

type panOSEntries struct {
	Entries []panOSEntry `xml:"entry"`
}

func (e panOSEntries) names() []string {
	names := []string{}
	for _, entry := range e.Entries {
		if entry.Name != "" {
			names = append(names, entry.Name)
		}
	}
	return names
}

// panOSResult holds the parts of a PAN-OS result the lookups read.
type panOSResult struct {
	Inner  string `xml:",innerxml"`
	Key    string `xml:"key"`
	System struct {
		Model string `xml:"model"`
	} `xml:"system"`
	Msg *struct {
		Inner string `xml:",innerxml"`
	} `xml:"msg"`
	Templates    panOSEntries `xml:"template"`
	Profiles     panOSEntries `xml:"ssl-tls-service-profile"`
	Certificates panOSEntries `xml:"certificate"`
	Vsys         struct {
		Entries []struct {
			Name         string       `xml:"name,attr"`
			Profiles     panOSEntries `xml:"ssl-tls-service-profile"`
			Certificates panOSEntries `xml:"certificate"`
		} `xml:"entry"`
	} `xml:"vsys"`
}

type panOSResponse struct {
	XMLName xml.Name `xml:"response"`
	Status  string   `xml:"status,attr"`
	Msg     *struct {
		Inner string `xml:",innerxml"`
	} `xml:"msg"`
	Result *panOSResult `xml:"result"`
}

// message is the text PAN-OS attached to the response: its msg, else the result's msg, else the
// whole result.
func (r panOSResponse) message() string {
	switch {
	case r.Msg != nil:
		return panOSText(r.Msg.Inner)
	case r.Result != nil && r.Result.Msg != nil:
		return panOSText(r.Result.Msg.Inner)
	case r.Result != nil:
		return panOSText(r.Result.Inner)
	}
	return ""
}

// panOSText joins every text node of an XML fragment with spaces.
func panOSText(fragment string) string {
	decoder := xml.NewDecoder(strings.NewReader(fragment))
	var parts []string
	for {
		token, err := decoder.Token()
		if err != nil {
			if !errors.Is(err, io.EOF) && len(parts) == 0 {
				return strings.TrimSpace(fragment)
			}
			break
		}
		if text, ok := token.(xml.CharData); ok {
			if trimmed := strings.TrimSpace(string(text)); trimmed != "" {
				parts = append(parts, trimmed)
			}
		}
	}
	return strings.Join(parts, " ")
}

// panOSSession is an authenticated PAN-OS XML API session.
type panOSSession struct {
	lookups *Lookups
	baseURL string
	tls     *tls.Config
	apiKey  string
}

func (l *Lookups) openPanOSSession(ctx context.Context, credentials paloAltoCredentials) (*panOSSession, error) {
	tlsConfig, err := customTLS(credentials.SSLCertificate, credentials.SSLRejectUnauthorized)
	if err != nil {
		return nil, err
	}
	if tlsConfig == nil {
		tlsConfig = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	tlsConfig.ServerName = credentials.Hostname
	port := panOSDefaultPort
	if credentials.Port != nil {
		port = *credentials.Port
	}
	session := &panOSSession{lookups: l, baseURL: fmt.Sprintf("https://%s:%d", credentials.Hostname, port), tls: tlsConfig}

	result, err := session.call(ctx, url.Values{"type": {"keygen"}, "user": {credentials.Username}, "password": {credentials.Password}})
	if err != nil {
		return nil, err
	}
	session.apiKey = strings.TrimSpace(result.Key)
	if session.apiKey == "" {
		return nil, &panOSAPIError{"PAN-OS did not return an API key for these credentials"}
	}
	return session, nil
}

func (s *panOSSession) call(ctx context.Context, form url.Values) (*panOSResult, error) {
	headers := map[string]string{}
	if s.apiKey != "" {
		headers["X-PAN-KEY"] = s.apiKey
	}
	var raw []byte
	err := s.lookups.doJSON(ctx, httpCall{
		Method:      "POST",
		URL:         s.baseURL + "/api/",
		Headers:     headers,
		Form:        form,
		TLS:         s.tls,
		NoRedirects: true,
		Timeout:     panOSRequestTimeout,
	}, &raw)
	var failed *statusError
	if errors.As(err, &failed) && len(bytes.TrimSpace(failed.Body)) > 0 {
		// PAN-OS explains a refusal in the XML body of the error response.
		raw, err = failed.Body, nil
	}
	if err != nil {
		return nil, err
	}

	var response panOSResponse
	if xml.Unmarshal(raw, &response) != nil {
		return nil, &panOSAPIError{"Received an unexpected response from PAN-OS. Verify the hostname and port point to the management interface."}
	}
	if response.Status != "success" {
		return nil, &panOSAPIError{firstNonEmpty(response.message(), "PAN-OS rejected the request")}
	}
	if response.Result == nil {
		return &panOSResult{}, nil
	}
	return response.Result, nil
}

func (s *panOSSession) config(ctx context.Context, xpath string) (*panOSResult, error) {
	return s.call(ctx, url.Values{"type": {"config"}, "action": {"get"}, "xpath": {xpath}})
}

func panOSConfigRoot(template string) string {
	if template == "" {
		return "/config"
	}
	return "/config/devices/" + panOSLocalhostEntry + "/template/entry[@name='" + template + "']/config"
}

// PanOSScopedName is an object defined in a virtual system, or shared when Vsys is nil.
type PanOSScopedName struct {
	Name string
	Vsys *string
}

type PanOSTemplates struct {
	IsPanorama bool
	Templates  []string
}

// ListPaloAltoTemplates lists a Panorama's templates; a firewall has none.
func (l *Lookups) ListPaloAltoTemplates(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID) (*PanOSTemplates, error) {
	var listed *PanOSTemplates
	err := l.withPanOSSession(ctx, actor, connectionID, "templates", func(session *panOSSession) error {
		info, err := session.call(ctx, url.Values{"type": {"op"}, "cmd": {"<show><system><info></info></system></show>"}})
		if err != nil {
			return err
		}
		model := strings.TrimSpace(info.System.Model)
		if model != "Panorama" && !strings.HasPrefix(model, "M-") {
			listed = &PanOSTemplates{Templates: []string{}}
			return nil
		}
		result, err := session.config(ctx, "/config/devices/"+panOSLocalhostEntry+"/template")
		if err != nil {
			return err
		}
		listed = &PanOSTemplates{IsPanorama: true, Templates: result.Templates.names()}
		return nil
	})
	return listed, err
}

// ListPaloAltoSSLTLSServiceProfiles lists the shared profiles, then each virtual system's.
func (l *Lookups) ListPaloAltoSSLTLSServiceProfiles(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, template string) ([]PanOSScopedName, error) {
	profiles := []PanOSScopedName{}
	err := l.withPanOSSession(ctx, actor, connectionID, "SSL/TLS service profiles", func(session *panOSSession) error {
		root := panOSConfigRoot(template)
		shared, err := session.config(ctx, root+"/shared/ssl-tls-service-profile")
		if err != nil {
			return err
		}
		perVsys, err := session.config(ctx, root+"/devices/"+panOSLocalhostEntry+"/vsys")
		if err != nil {
			return err
		}
		for _, name := range shared.Profiles.names() {
			profiles = append(profiles, PanOSScopedName{Name: name})
		}
		for _, vsys := range perVsys.Vsys.Entries {
			for _, name := range vsys.Profiles.names() {
				profiles = append(profiles, PanOSScopedName{Name: name, Vsys: &vsys.Name})
			}
		}
		return nil
	})
	return profiles, err
}

// ListPaloAltoCertificates lists the certificates that have a private key, shared ones first.
func (l *Lookups) ListPaloAltoCertificates(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, template string) ([]PanOSScopedName, error) {
	certificates := []PanOSScopedName{}
	err := l.withPanOSSession(ctx, actor, connectionID, "certificates", func(session *panOSSession) error {
		root := panOSConfigRoot(template)
		shared, err := session.config(ctx, root+"/shared/certificate")
		if err != nil {
			return err
		}
		perVsys, err := session.config(ctx, root+"/devices/"+panOSLocalhostEntry+"/vsys")
		if err != nil {
			return err
		}
		for _, entry := range shared.Certificates.Entries {
			if entry.PrivateKey != nil {
				certificates = append(certificates, PanOSScopedName{Name: entry.Name})
			}
		}
		for _, vsys := range perVsys.Vsys.Entries {
			for _, entry := range vsys.Certificates.Entries {
				if entry.PrivateKey != nil {
					certificates = append(certificates, PanOSScopedName{Name: entry.Name, Vsys: &vsys.Name})
				}
			}
		}
		return nil
	})
	return certificates, err
}

func (l *Lookups) withPanOSSession(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, resource string, work func(*panOSSession) error) error {
	var credentials paloAltoCredentials
	connection, err := l.connectDirect(ctx, actor, models.AppPaloAltoNetworks, connectionID, &credentials)
	if err != nil {
		return err
	}
	session, err := l.openPanOSSession(ctx, credentials)
	if err == nil {
		err = work(session)
	}
	if err != nil {
		return errutil.BadRequest("Failed to list %s for Palo Alto Networks connection '%s': %s", resource, connection.Name, describePanOSError(err))
	}
	return nil
}

// describePanOSError turns a transport failure into advice about the management interface.
func describePanOSError(err error) string {
	var api *panOSAPIError
	var refusal *errutil.Error
	var hostname x509.HostnameError
	var unknownAuthority x509.UnknownAuthorityError
	var invalid x509.CertificateInvalidError
	var timeout net.Error
	var unreachable *net.OpError
	detail := err.Error()
	switch {
	case errors.As(err, &api):
		return api.message
	case errors.As(err, &refusal):
		return refusal.Message
	case errors.As(err, &hostname):
		return "the management interface's TLS certificate isn't issued to this hostname (" + detail + "). The PAN-OS default certificate is issued to the device's serial number. Connect with a name the certificate lists, install a different management certificate, or turn off Reject Unauthorized."
	case errors.As(err, &unknownAuthority), errors.As(err, &invalid):
		return "the management interface's TLS certificate is not trusted (" + detail + "). Add its CA certificate in the connection's SSL settings, or turn off Reject Unauthorized."
	case errors.As(err, &timeout) && timeout.Timeout():
		return "the request to PAN-OS timed out"
	case errors.As(err, &unreachable):
		return "the management interface could not be reached (" + detail + "). Check the hostname and port, and that HTTPS management access is allowed from Infisical or the gateway."
	}
	return detail
}
