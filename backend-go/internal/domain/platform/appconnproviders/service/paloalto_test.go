package service

import (
	"encoding/xml"
	"testing"
)

func TestPanOSResponseParsing(t *testing.T) {
	t.Run("a refusal reports every text node of its message", func(t *testing.T) {
		var response panOSResponse
		raw := `<response status="error" code="403"><result><msg><line>Invalid</line><line> Credential </line></msg></result></response>`
		if err := xml.Unmarshal([]byte(raw), &response); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if response.Status != "error" || response.message() != "Invalid Credential" {
			t.Fatalf("status=%q message=%q", response.Status, response.message())
		}
	})

	t.Run("certificates keep their scope and private key marker", func(t *testing.T) {
		var response panOSResponse
		raw := `<response status="success"><result><vsys>
			<entry name="vsys1">
				<certificate><entry name="with-key"><private-key>x</private-key></entry><entry name="ca-only"/></certificate>
				<ssl-tls-service-profile><entry name="web"/></ssl-tls-service-profile>
			</entry></vsys></result></response>`
		if err := xml.Unmarshal([]byte(raw), &response); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		vsys := response.Result.Vsys.Entries
		if len(vsys) != 1 || vsys[0].Name != "vsys1" {
			t.Fatalf("vsys = %+v", vsys)
		}
		certificates := vsys[0].Certificates.Entries
		if len(certificates) != 2 || certificates[0].PrivateKey == nil || certificates[1].PrivateKey != nil {
			t.Fatalf("certificates = %+v", certificates)
		}
		if names := vsys[0].Profiles.names(); len(names) != 1 || names[0] != "web" {
			t.Fatalf("profiles = %v", names)
		}
	})

	t.Run("a non PAN-OS document is rejected", func(t *testing.T) {
		var response panOSResponse
		if err := xml.Unmarshal([]byte(`<html><body>login</body></html>`), &response); err == nil {
			t.Fatal("expected an error for a foreign root element")
		}
	})
}

func TestPanOSConfigRoot(t *testing.T) {
	if got := panOSConfigRoot(""); got != "/config" {
		t.Fatalf("got %q", got)
	}
	want := "/config/devices/entry[@name='localhost.localdomain']/template/entry[@name='Branch']/config"
	if got := panOSConfigRoot("Branch"); got != want {
		t.Fatalf("got %q", got)
	}
}
