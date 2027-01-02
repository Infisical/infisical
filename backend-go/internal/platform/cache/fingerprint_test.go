package cache_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/cache"
	"github.com/infisical/api/internal/platform/keystore"
)

type recorder struct {
	results   []cache.LookupResult
	durations int
}

func (r *recorder) Lookup(_ context.Context, result cache.LookupResult) {
	r.results = append(r.results, result)
}
func (r *recorder) FingerprintDuration(context.Context, time.Duration) { r.durations++ }

type role struct {
	Role string `json:"role"`
}

type fpFixture struct {
	cache    *cache.Cache
	store    *brokenStore
	observed *recorder
	fp       *loader[string]
	data     *loader[role]
}

func newFP(fingerprint string, data role) *fpFixture {
	store := &brokenStore{MemoryKeyStore: keystore.NewMemoryKeyStore()}
	observed := &recorder{}
	return &fpFixture{
		cache: cache.New(store, quiet, observed), store: store, observed: observed,
		fp: &loader[string]{value: fingerprint}, data: &loader[role]{value: data},
	}
}

func (f *fpFixture) entry(markerTTL time.Duration) cache.FingerprintedEntry[role] {
	return cache.FingerprintedEntry[role]{
		DataKey: "data", MarkerKey: "marker", MarkerTTL: markerTTL, DataTTL: 10 * time.Minute,
		Fingerprint: f.fp.load, Load: f.data.load,
	}
}

func (f *fpFixture) seed(t *testing.T, marker, data string) {
	t.Helper()
	if marker != "" {
		require.NoError(t, f.store.SetItem(ctx, "marker", marker))
	}
	if data != "" {
		require.NoError(t, f.store.SetItem(ctx, "data", data))
	}
}

func (f *fpFixture) stored(key string) string {
	value, _, _ := f.store.MemoryKeyStore.LookupItem(ctx, key)
	return value
}

func TestGetFingerprinted_MarkerAndDataHitReadsNothing(t *testing.T) {
	f := newFP("fp-new", role{Role: "member"})
	f.seed(t, "1", `{"fingerprint":"fp-abc","payload":{"role":"admin"}}`)

	got, err := cache.GetFingerprinted(ctx, f.cache, f.entry(10*time.Second))
	require.NoError(t, err)
	assert.Equal(t, "admin", got.Role)
	assert.Zero(t, f.fp.calls)
	assert.Zero(t, f.data.calls)
	assert.Equal(t, []cache.LookupResult{cache.ResultMarkerHit}, f.observed.results)
}

func TestGetFingerprinted_ZeroMarkerTTLChecksEveryReadAndWritesNoMarker(t *testing.T) {
	f := newFP("fp-new", role{Role: "member"})
	f.seed(t, "", `{"fingerprint":"fp-old","payload":{"role":"admin"}}`)

	got, err := cache.GetFingerprinted(ctx, f.cache, f.entry(0))
	require.NoError(t, err)
	assert.Equal(t, "member", got.Role)
	assert.Empty(t, f.stored("marker"))
	assert.JSONEq(t, `{"fingerprint":"fp-new","payload":{"role":"member"}}`, f.stored("data"))

	_, err = cache.GetFingerprinted(ctx, f.cache, f.entry(0))
	require.NoError(t, err)
	assert.Equal(t, 2, f.fp.calls)
	assert.Equal(t, 1, f.data.calls)
}

func TestGetFingerprinted_MarkerMissWithMatchingFingerprintResetsMarker(t *testing.T) {
	f := newFP("fp-abc", role{Role: "member"})
	f.seed(t, "", `{"fingerprint":"fp-abc","payload":{"role":"admin"}}`)

	got, err := cache.GetFingerprinted(ctx, f.cache, f.entry(10*time.Second))
	require.NoError(t, err)
	assert.Equal(t, "admin", got.Role)
	assert.Equal(t, 1, f.fp.calls)
	assert.Zero(t, f.data.calls)
	assert.Equal(t, "fp-abc", f.stored("marker"))
	ttl, _ := f.store.TTL(ctx, "marker")
	assert.EqualValues(t, 10, ttl)
	assert.Equal(t, []cache.LookupResult{cache.ResultFingerprintMatch}, f.observed.results)
	assert.Equal(t, 1, f.observed.durations)
}

func TestGetFingerprinted_MismatchOrNoDataRefetchesAndWritesBoth(t *testing.T) {
	for name, seeded := range map[string]string{
		"fingerprint mismatch": `{"fingerprint":"fp-old","payload":{"role":"admin"}}`,
		"no cached data":       "",
		"unreadable data":      `{broken`,
	} {
		t.Run(name, func(t *testing.T) {
			f := newFP("fp-new", role{Role: "member"})
			f.seed(t, "", seeded)

			got, err := cache.GetFingerprinted(ctx, f.cache, f.entry(10*time.Second))
			require.NoError(t, err)
			assert.Equal(t, "member", got.Role)
			assert.Equal(t, 1, f.data.calls)
			assert.JSONEq(t, `{"fingerprint":"fp-new","payload":{"role":"member"}}`, f.stored("data"))
			assert.Equal(t, "fp-new", f.stored("marker"))
			ttl, _ := f.store.TTL(ctx, "data")
			assert.EqualValues(t, 600, ttl)
			assert.Equal(t, []cache.LookupResult{cache.ResultFullRefetch}, f.observed.results)
		})
	}
}

func TestGetFingerprinted_CheckRunsOnCachedPayload(t *testing.T) {
	f := newFP("fp-abc", role{Role: "member"})
	f.seed(t, "1", `{"fingerprint":"fp-abc","payload":{"role":"admin"}}`)
	entry := f.entry(10 * time.Second)
	entry.Check = func(r *role) error { r.Role += "!"; return nil }

	got, err := cache.GetFingerprinted(ctx, f.cache, entry)
	require.NoError(t, err)
	assert.Equal(t, "admin!", got.Role)
}

func TestGetFingerprinted_KeyStoreFailuresStillAnswer(t *testing.T) {
	f := newFP("fp-new", role{Role: "member"})
	f.store.failReads, f.store.failWrites = true, true

	got, err := cache.GetFingerprinted(ctx, f.cache, f.entry(10*time.Second))
	require.NoError(t, err)
	assert.Equal(t, "member", got.Role)
	assert.Equal(t, 1, f.fp.calls)
	assert.Equal(t, 1, f.data.calls)
}

func TestGetFingerprinted_FingerprintFailureBypassesCache(t *testing.T) {
	f := newFP("", role{Role: "member"})
	f.fp.err = errors.New("db timeout")
	f.seed(t, "", `{"fingerprint":"fp-old","payload":{"role":"admin"}}`)

	got, err := cache.GetFingerprinted(ctx, f.cache, f.entry(10*time.Second))
	require.NoError(t, err)
	assert.Equal(t, "member", got.Role)
	assert.Empty(t, f.stored("marker"))
	assert.Contains(t, f.stored("data"), "fp-old", "nothing is written when the fingerprint is unknown")
	assert.Equal(t, []cache.LookupResult{cache.ResultFingerprintError}, f.observed.results)
}

func TestGetFingerprinted_LoadErrorIsReturnedAndCacheUnchanged(t *testing.T) {
	f := newFP("fp-new", role{})
	boom := errors.New("db down")
	f.data.err = boom
	before := `{"fingerprint":"fp-old","payload":{"role":"admin"}}`
	f.seed(t, "", before)

	_, err := cache.GetFingerprinted(ctx, f.cache, f.entry(10*time.Second))
	require.ErrorIs(t, err, boom)
	assert.Equal(t, before, f.stored("data"))
	assert.Empty(t, f.stored("marker"))
}

func (f *fpFixture) keys(markerTTL time.Duration) cache.FingerprintKeys {
	return cache.FingerprintKeys{DataKey: "data", MarkerKey: "marker", MarkerTTL: markerTTL, Fingerprint: f.fp.load}
}

func TestServedFingerprint_LiveMarkerWinsOverChangedSource(t *testing.T) {
	f := newFP("fp-new", role{})
	f.seed(t, "fp-served", `{"fingerprint":"fp-served","payload":{}}`)

	got, err := cache.ServedFingerprint(ctx, f.cache, f.keys(10*time.Second))
	require.NoError(t, err)
	assert.Equal(t, "fp-served", got)
	assert.Zero(t, f.fp.calls)
}

func TestServedFingerprint_StaleDataGivesFreshFingerprintWithoutMarker(t *testing.T) {
	f := newFP("fp-new", role{})
	f.seed(t, "", `{"fingerprint":"fp-old","payload":{}}`)

	got, err := cache.ServedFingerprint(ctx, f.cache, f.keys(10*time.Second))
	require.NoError(t, err)
	assert.Equal(t, "fp-new", got)
	assert.Empty(t, f.stored("marker"))
}

func TestServedFingerprint_MatchingDataRenewsMarker(t *testing.T) {
	f := newFP("fp-abc", role{})
	f.seed(t, "", `{"fingerprint":"fp-abc","payload":{}}`)

	got, err := cache.ServedFingerprint(ctx, f.cache, f.keys(10*time.Second))
	require.NoError(t, err)
	assert.Equal(t, "fp-abc", got)
	assert.Equal(t, "fp-abc", f.stored("marker"))
}

func TestServedFingerprint_IgnoresLegacyMarkerAndZeroTTL(t *testing.T) {
	f := newFP("fp-new", role{})
	f.seed(t, "1", "")

	got, err := cache.ServedFingerprint(ctx, f.cache, f.keys(10*time.Second))
	require.NoError(t, err)
	assert.Equal(t, "fp-new", got)

	f.seed(t, "fp-served", "")
	got, err = cache.ServedFingerprint(ctx, f.cache, f.keys(0))
	require.NoError(t, err)
	assert.Equal(t, "fp-new", got, "with no marker TTL the marker is never read")
}
