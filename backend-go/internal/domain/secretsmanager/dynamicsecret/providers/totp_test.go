package providers

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestTotpMatchesRFC6238Vectors(t *testing.T) {
	// RFC 6238 appendix B, SHA1 key "12345678901234567890" in base32.
	cfg := totpConfig{secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", period: 30, digits: 8, algorithm: "sha1"}
	code, err := totpCode(cfg, time.Unix(59, 0))
	require.NoError(t, err)
	require.Equal(t, "94287082", code)
	code, err = totpCode(cfg, time.Unix(1111111109, 0))
	require.NoError(t, err)
	require.Equal(t, "07081804", code)
}

func TestTotpCreateFromURL(t *testing.T) {
	now := time.Unix(59, 0)
	p := Totp{Now: func() time.Time { return now }}
	issued, err := p.Create(t.Context(), CreateRequest{Inputs: Inputs{
		"configType": "url", "url": "otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8",
	}})
	require.NoError(t, err)
	require.Equal(t, "94287082", issued.Data["TOTP"])
	require.Equal(t, 1, issued.Data["TIME_REMAINING"])
	require.Len(t, issued.EntityID, 32)
}

func TestTotpValidateInputs(t *testing.T) {
	_, err := Totp{}.ValidateInputs(t.Context(), Inputs{"configType": "url", "url": "otpauth://totp/x?digits=6"}, ValidateMeta{})
	require.ErrorContains(t, err, "OTP URL must contain secret field")
	out, err := Totp{}.ValidateInputs(t.Context(), Inputs{"configType": "manual", "secret": " AB CD "}, ValidateMeta{})
	require.NoError(t, err)
	require.Equal(t, "ABCD", out["secret"])
}

func TestSanitizeRedactsWholeWords(t *testing.T) {
	require.Equal(t, "auth failed for [REDACTED]: bad [REDACTED]", sanitize("auth failed for admin: bad hunter2", "admin", "hunter2"))
	require.Equal(t, "adminx ok", sanitize("adminx ok", "admin"))
}
