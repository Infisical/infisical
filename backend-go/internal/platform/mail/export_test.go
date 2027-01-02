package mail

import "testing"

// UseImplicitTLSPort makes port the implicit TLS port for the duration of the test.
func UseImplicitTLSPort(t *testing.T, port int) {
	t.Helper()
	previous := implicitTLSPort
	implicitTLSPort = port
	t.Cleanup(func() { implicitTLSPort = previous })
}

func DefaultHeloName(hostname string) string { return defaultHeloName(hostname) }
