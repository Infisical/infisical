package clients

import "testing"

func TestStsEndpoint(t *testing.T) {
	cases := []struct {
		region     string
		fips       bool
		wantRegion string
		wantFips   bool
	}{
		{"", false, "us-east-1", false},
		{"eu-west-1", false, "eu-west-1", false},
		{"us-gov-west-1", true, "us-gov-west-1", true},
		{"ca-central-1", true, "ca-central-1", true},
		{"eu-west-1", true, "us-east-1", true},
		{"cn-north-1", true, "cn-north-1", false},
		{"", true, "us-east-1", true},
	}
	for _, c := range cases {
		region, fips := stsEndpoint(c.region, c.fips)
		if region != c.wantRegion || fips != c.wantFips {
			t.Errorf("stsEndpoint(%q, %v) = %q, %v; want %q, %v", c.region, c.fips, region, fips, c.wantRegion, c.wantFips)
		}
	}
}
