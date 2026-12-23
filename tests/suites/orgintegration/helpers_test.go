package orgintegration_test

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func jsonBody(t *testing.T, v any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

func requireStatus(t *testing.T, want, got int, body []byte) {
	t.Helper()
	require.Equalf(t, want, got, "answered %d: %s", got, apierr.Body(body))
}

// jsonAt is the value under a path of object keys in a JSON body, for a response whose
// generated type is a union and so cannot say which branch the server sent.
func jsonAt(t *testing.T, body []byte, path ...string) any {
	t.Helper()
	var value any
	require.NoErrorf(t, json.Unmarshal(body, &value), "not JSON: %s", apierr.Body(body))
	for _, key := range path {
		object, ok := value.(map[string]any)
		require.Truef(t, ok, "no object holds %q in %s", key, apierr.Body(body))
		value = object[key]
	}
	return value
}
