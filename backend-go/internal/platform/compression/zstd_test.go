package compression

import (
	"bytes"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestZstd_RoundTrip(t *testing.T) {
	for _, payload := range [][]byte{{}, []byte("hello"), bytes.Repeat([]byte(`{"secretKey":"DB_URL"}`), 5000)} {
		got, err := DecompressZstd(CompressZstd(payload))
		require.NoError(t, err)
		require.True(t, bytes.Equal(payload, got))
	}
}

func TestZstd_CompressesRepetitiveInput(t *testing.T) {
	payload := bytes.Repeat([]byte("a"), 1<<20)
	require.Less(t, len(CompressZstd(payload)), len(payload)/100)
}

func TestZstd_RejectsGarbage(t *testing.T) {
	_, err := DecompressZstd([]byte("not zstd"))
	require.Error(t, err)
}
