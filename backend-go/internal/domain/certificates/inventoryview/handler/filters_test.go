package handler

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/errutil"
)

func TestParseFilters(t *testing.T) {
	t.Run("empty body stores an empty document", func(t *testing.T) {
		f, doc, err := parseFilters(nil)
		require.NoError(t, err)
		require.JSONEq(t, `{}`, string(doc))
		require.False(t, f.FiltersApplications)
	})

	t.Run("normalizes dates and trims metadata", func(t *testing.T) {
		f, doc, err := parseFilters([]byte(`{"notAfterTo":"2026-03-01","keyAlgorithm":"RSA_2048","source":["issued"],
			"metadata":[{"key":" team ","value":" core "}],"applicationIds":["3f1c2f8e-2d5b-4a44-9a57-6f0b1f2d9c11"]}`))
		require.NoError(t, err)
		require.JSONEq(t, `{"notAfterTo":"2026-03-01T00:00:00.000Z","keyAlgorithm":"RSA_2048","source":["issued"],
			"metadata":[{"key":"team","value":"core"}],"applicationIds":["3f1c2f8e-2d5b-4a44-9a57-6f0b1f2d9c11"]}`, string(doc))
		require.True(t, f.FiltersApplications)
	})

	t.Run("rejects unknown keys", func(t *testing.T) {
		_, _, err := parseFilters([]byte(`{"bogus":1}`))
		var v *errutil.ValidationError
		require.ErrorAs(t, err, &v)
		require.Equal(t, "unrecognized_keys", v.Issues[0].Code)
		require.Equal(t, "Unrecognized key(s) in object: 'bogus'", v.Issues[0].Message)
	})

	t.Run("rejects invalid ids and sizes", func(t *testing.T) {
		_, _, err := parseFilters([]byte(`{"caIds":["nope"],"keySizes":[0]}`))
		var v *errutil.ValidationError
		require.ErrorAs(t, err, &v)
		require.Len(t, v.Issues, 2)
	})
}
