package models_test

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/certificatetemplate/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// Expected values were taken from the safe-regex package the TS validator calls.
func TestIsSafePattern(t *testing.T) {
	cases := map[string]bool{
		"*.example.com":          true,
		"a*b*":                   false,
		"a**":                    true,
		`\`:                      true,
		strings.Repeat("a*", 26): true,
		strings.Repeat("a*", 25): false,
		"x.*":                    false,
		`\d*`:                    false,
		`foo\`:                   true,
		"*":                      true,
	}
	for pattern, unsafe := range cases {
		require.Equal(t, !unsafe, models.IsSafePattern(pattern), pattern)
	}
}

func draft() models.Draft {
	return models.Draft{CAID: "ca", Name: " web ", CommonName: ".*.example.com", SubjectAlternativeName: "example.com", TTL: "30d"}
}

func issues(t *testing.T, err error) []string {
	t.Helper()
	var verr *errutil.ValidationError
	require.ErrorAs(t, err, &verr)
	var out []string
	for _, is := range verr.Issues {
		out = append(out, is.Message)
	}
	return out
}

func TestNewTemplate(t *testing.T) {
	tpl, err := models.NewTemplate(draft())
	require.NoError(t, err)
	require.Equal(t, "web", tpl.Name())
	require.Equal(t, models.DefaultKeyUsages, tpl.Record().KeyUsages)
	require.Equal(t, []string{}, tpl.Record().ExtendedKeyUsages)

	d := draft()
	d.CommonName = "bad$name"
	_, err = models.NewTemplate(d)
	require.Equal(t, []string{"Invalid pattern: only alphanumeric characters, spaces, *, ., @, -, and \\ are allowed."}, issues(t, err))

	d = draft()
	d.SubjectAlternativeName = "*.example.com"
	_, err = models.NewTemplate(d)
	require.Equal(t, []string{"Unsafe REGEX pattern"}, issues(t, err))

	for _, ttl := range []string{"0", "-1d", "soon", ""} {
		d = draft()
		d.TTL = ttl
		_, err = models.NewTemplate(d)
		require.Equal(t, []string{"TTL must be a positive number"}, issues(t, err), ttl)
	}

	d = draft()
	d.Name = "Web"
	d.KeyUsages = []string{"digitalSignature", "sign"}
	_, err = models.NewTemplate(d)
	require.Equal(t, []string{
		"Slug field can only contain lowercase letters, numbers, and hyphens",
		"Invalid enum value. Expected 'digitalSignature' | 'keyEncipherment' | 'nonRepudiation' | 'dataEncipherment' | 'keyAgreement' | 'keyCertSign' | 'cRLSign' | 'encipherOnly' | 'decipherOnly', received 'sign'",
	}, issues(t, err))
}

func TestEditKeepsUnsetFields(t *testing.T) {
	tpl, err := models.NewTemplate(draft())
	require.NoError(t, err)
	ttl := "1y"
	tpl.Edit(models.Changes{TTL: &ttl, ExtendedKeyUsages: []string{}})
	r := tpl.Record()
	require.Equal(t, "1y", r.TTL)
	require.Equal(t, ".*.example.com", r.CommonName)
	require.Equal(t, models.DefaultKeyUsages, r.KeyUsages)
	require.Empty(t, r.ExtendedKeyUsages)

	bad := "x"
	bad2 := ""
	require.Error(t, models.Changes{TTL: &bad, CommonName: &bad2}.Validate())
}
