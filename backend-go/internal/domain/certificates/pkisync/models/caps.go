package models

import (
	"fmt"
	"regexp"
	"strings"
)

// Any reports whether a filter is set. A set but empty list matches nothing.
func (f *Filters) Any() bool {
	return f != nil && (f.ProfileIDs != nil || f.CertificateOrderIDs != nil || f.Metadata != nil)
}

// OnlyCertificateOrders reports whether the certificate order list is the sync's only filter, the one
// shape where certificates can be attached one at a time.
func (f *Filters) OnlyCertificateOrders() bool {
	return f != nil && f.ProfileIDs == nil && f.Metadata == nil
}

// SelectsFutureCertificates reports whether a filter other than the order list is set; those filters
// also take certificates issued later.
func (f *Filters) SelectsFutureCertificates() bool {
	return f != nil && (f.ProfileIDs != nil || f.Metadata != nil)
}

// CertificateCap is a limit on how many certificates a sync can hold, with the message to show when a
// change would exceed it.
type CertificateCap struct {
	Max    int
	reason func(count int) string
}

func (c CertificateCap) Reason(count int) string { return c.reason(count) }

type hostCommandKind string

const (
	hostCommandHealthCheck hostCommandKind = "health check"
	hostCommandPostSync    hostCommandKind = "post-sync command"
)

const (
	HealthCheckCommandOption = "healthCheckCommand"
	PostSyncCommandOption    = "postSyncCommand"
)

const (
	gcpMaxCertificatesPerMapEntry     = 4
	oneCertificateWithBindingsMessage = "A Windows Server Certificate Store sync with IIS bindings holds exactly one certificate, because a binding serves one certificate. Unlink the others, or create a separate sync for each certificate."
)

var (
	namePlaceholder        = regexp.MustCompile(`\{\{(certificateId|shortCertificateId|profileId|applicationId|applicationName|commonName)\}\}`)
	hostCommandVariable    = regexp.MustCompile(`\{\{\s*([a-zA-Z0-9_]+)\s*\}\}`)
	singleCertificateVars  = []string{"certificatePath", "commonName", "thumbprint"}
	everyCertificateVars   = []string{"certificateFiles", "certificateDirectory"}
	unavailableHostCmdVars = map[Destination][]string{
		DestWindowsCertificateStore: {"certificatePath", "certificateDirectory", "certificateFiles", "exportPassword", "pkcs12Password"},
	}
)

// MaxCertificates is the destination's own limit, if it has one.
func (d Destination) MaxCertificates() *int {
	for _, o := range options {
		if o.Destination == d {
			return o.MaxCertificates
		}
	}
	return nil
}

// DisplayName is the destination's product name.
func (d Destination) DisplayName() string {
	for _, o := range options {
		if o.Destination == d {
			return o.Name
		}
	}
	return string(d)
}

func (d Destination) hostCommandVariableAvailable(variable string) bool {
	for _, v := range unavailableHostCmdVars[d] {
		if v == variable {
			return false
		}
	}
	return true
}

func usedHostCommandVariables(command string) map[string]bool {
	used := map[string]bool{}
	for _, m := range hostCommandVariable.FindAllStringSubmatch(command, -1) {
		used[m[1]] = true
	}
	return used
}

func stringOption(options map[string]any, key string) string {
	s, _ := options[key].(string)
	return s
}

// CertificateCaps are every limit on the number of certificates the sync can hold.
func (s *Sync) CertificateCaps() []CertificateCap {
	var caps []CertificateCap
	if max := s.Destination.MaxCertificates(); max != nil {
		limit := *max
		caps = append(caps, CertificateCap{Max: limit, reason: func(int) string {
			return fmt.Sprintf("%s certificate sync supports at most %d certificate%s", s.Destination.DisplayName(), limit, plural(limit))
		}})
	}
	if !namePlaceholder.MatchString(stringOption(s.SyncOptions, "certificateNameSchema")) {
		caps = append(caps, CertificateCap{Max: 1, reason: func(int) string {
			return "This certificate sync's certificate name schema has no placeholder, so it holds only one certificate. Add {{certificateId}} or {{commonName}} to hold more."
		}})
	}
	for _, cmd := range []struct {
		kind    hostCommandKind
		command string
	}{
		{hostCommandHealthCheck, stringOption(s.SyncOptions, HealthCheckCommandOption)},
		{hostCommandPostSync, stringOption(s.SyncOptions, PostSyncCommandOption)},
	} {
		used := usedHostCommandVariables(cmd.command)
		var single []string
		for _, v := range singleCertificateVars {
			if used[v] {
				single = append(single, "{{"+v+"}}")
			}
		}
		if len(single) == 0 {
			continue
		}
		var every []string
		for _, v := range everyCertificateVars {
			if s.Destination.hostCommandVariableAvailable(v) {
				every = append(every, "{{"+v+"}}")
			}
		}
		advice := "Remove it, or link a single certificate."
		if len(every) > 0 {
			advice = fmt.Sprintf("Use %s to write a command that covers every certificate in the run.", strings.Join(every, " or "))
		}
		message := fmt.Sprintf("This sync's %s uses %s. A variable that names one certificate can only be used on a sync with a single certificate linked. %s",
			cmd.kind, strings.Join(single, ", "), advice)
		caps = append(caps, CertificateCap{Max: 1, reason: func(int) string { return message }})
	}
	if s.Destination == DestWindowsCertificateStore && s.HasIISBindings() {
		caps = append(caps, CertificateCap{Max: 1, reason: func(int) string { return oneCertificateWithBindingsMessage }})
	}
	if s.Destination == DestGcpCertificateManager {
		if certificateMap := s.gcpCertificateMap(); certificateMap != "" {
			caps = append(caps, CertificateCap{Max: gcpMaxCertificatesPerMapEntry, reason: func(count int) string {
				return fmt.Sprintf("This sync attaches its certificates to the GCP certificate map %q, and GCP allows at most %d certificates in one certificate map entry. Turn off the certificate map binding to sync %d certificates, or link at most %d.",
					certificateMap, gcpMaxCertificatesPerMapEntry, count, gcpMaxCertificatesPerMapEntry)
			}})
		}
	}
	return caps
}

// CheckCertificateCount returns the reason the sync cannot hold count certificates, or "" when it can.
func (s *Sync) CheckCertificateCount(count int) string {
	for _, c := range s.CertificateCaps() {
		if count > c.Max {
			return c.Reason(count)
		}
	}
	return ""
}

// CanRemoveCertificates reports whether the sync deletes unlinked certificates at the destination.
func (s *Sync) CanRemoveCertificates() bool {
	v, _ := s.SyncOptions["canRemoveCertificates"].(bool)
	return v
}

// HasIISBindings reports whether a Windows certificate store sync serves its certificate on IIS bindings.
func (s *Sync) HasIISBindings() bool {
	bindings, _ := s.SyncOptions["iisBindings"].([]any)
	return len(bindings) > 0
}

func (s *Sync) gcpCertificateMap() string {
	binding, _ := s.DestinationConfig["certificateMapBinding"].(map[string]any)
	return stringOption(binding, "certificateMap")
}

// UnlinkRefusal returns why the destination cannot lose the certificates a change unlinks, or "" when
// it can. replacementChosen is whether the caller named a certificate to put in their place;
// importableRemaining whether a remaining certificate can replace the one IIS bindings serve.
func (s *Sync) UnlinkRefusal(remaining, unlinkedAtDestination int, replacementChosen, importableRemaining bool) string {
	switch s.Destination {
	case DestPaloAltoNetworksSslTlsProfile:
		if !s.CanRemoveCertificates() || unlinkedAtDestination == 0 || remaining > 0 || replacementChosen {
			return ""
		}
		return fmt.Sprintf("This change deletes the certificate that SSL/TLS service profile '%s' uses, and PAN-OS won't leave a profile without a certificate. Choose a replacement certificate, or select another certificate order for the sync.",
			stringOption(s.DestinationConfig, "sslTlsServiceProfileName"))
	case DestWindowsCertificateStore:
		if !s.HasIISBindings() || unlinkedAtDestination == 0 || importableRemaining {
			return ""
		}
		return "This change unlinks the certificate the sync's IIS bindings serve and leaves no active, unrenewed RSA certificate whose private key Infisical can read to put in its place, so the bindings would keep serving it and every sync with Remove certificates on would fail to delete it. Select another certificate for the sync."
	default:
		return ""
	}
}

// ChecksUnlinks reports whether the destination refuses some unlinks (UnlinkRefusal).
func (d Destination) ChecksUnlinks() bool {
	return d == DestPaloAltoNetworksSslTlsProfile || d == DestWindowsCertificateStore
}

func plural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

// CertificateOrderFilter returns the sync's filters when its certificate order list is the only filter, so
// certificates can be attached one at a time; otherwise reason says why not.
func (s *Sync) CertificateOrderFilter() (filters Filters, reason string) {
	switch {
	case s.ApplicationID == nil:
		return Filters{}, "This PKI sync is not attached to an Application, so its certificates cannot be changed. Create a sync inside an Application to select certificates by filter."
	case s.Filters == nil:
		return Filters{}, "This PKI sync has no filters, so certificates cannot be attached one at a time. Set its filters instead."
	case !s.Filters.OnlyCertificateOrders():
		return Filters{}, "This PKI sync selects certificates by another filter, so they cannot be attached one at a time. Edit its filters instead."
	default:
		return *s.Filters, ""
	}
}
