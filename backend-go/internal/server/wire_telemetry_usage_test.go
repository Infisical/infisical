package server

import "testing"

func TestOldestAndNewestCLIRelease_OrdersByReleaseNumber(t *testing.T) {
	oldest, newest := oldestAndNewestCLIRelease([]string{"0.43.131", "devel", "0.43.9-devel", "0.44.0", "not-a-version"})
	if oldest == nil || newest == nil || *oldest != "0.43.9-devel" || *newest != "0.44.0" {
		t.Errorf("oldest = %v, newest = %v; want 0.43.9-devel and 0.44.0", oldest, newest)
	}
}

func TestOldestAndNewestCLIRelease_NoReleaseVersionIsNil(t *testing.T) {
	oldest, newest := oldestAndNewestCLIRelease([]string{"devel"})
	if oldest != nil || newest != nil {
		t.Errorf("oldest = %v, newest = %v; want nil", oldest, newest)
	}
}
