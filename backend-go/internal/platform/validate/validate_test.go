package validate

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/errutil"
)

func TestCharacters_AllowedSets(t *testing.T) {
	assert.True(t, Characters(Alphabets)("hello"))
	assert.False(t, Characters(Alphabets)("hello world"))
	assert.True(t, Characters(Alphabets, Spaces)("hello world"))

	assert.True(t, Characters(Numbers)("1234567890"))
	assert.True(t, Characters(AlphaNumeric)("helloWORLD1234567890"))
	assert.False(t, Characters(AlphaNumeric)("helloWORLD1234567890-"))

	assert.True(t, Characters(AlphaNumeric, Hyphen)("Hello-World"))
	assert.True(t, Characters(AlphaNumeric, Plus)("Hello+World"))
	assert.True(t, Characters(AlphaNumeric, Underscore)("Hello_World"))
	assert.True(t, Characters(AlphaNumeric, Colon)("Hello:World"))
	assert.False(t, Characters(AlphaNumeric, Underscore)("Hello World"))
	assert.False(t, Characters(AlphaNumeric)(""), "an empty string has no allowed characters")
}

func TestCharacters_EveryTypeCompilesAndMatchesItsOwnCharacter(t *testing.T) {
	samples := map[CharacterType]string{
		Alphabets: "a", Numbers: "1", AlphaNumeric: "a1", Spaces: " ", SpecialCharacters: `!@#$%^&*()_+-=[]{}|;:'",.<>/?\`,
		Punctuation: ".,;:!?", Period: ".", Underscore: "_", Colon: ":", ForwardSlash: "/", Equals: "=", Plus: "+",
		Hyphen: "-", At: "@", Asterisk: "*", Ampersand: "&", Question: "?", Hash: "#", Percent: "%", Dollar: "$",
		Caret: "^", Backtick: "`", Pipe: "|", Backslash: `\`, OpenParen: "(", CloseParen: ")", OpenBracket: "[",
		CloseBracket: "]", OpenBrace: "{", CloseBrace: "}", LessThan: "<", GreaterThan: ">", SingleQuote: "'",
		DoubleQuote: `"`, Comma: ",", Semicolon: ";", Exclamation: "!", Fullstop: ".", UnicodeLettersAndDigits: "é9",
	}
	require.Len(t, samples, len(characterClass))
	for characterType, sample := range samples {
		assert.True(t, Characters(characterType)(sample), characterType)
		assert.False(t, Characters(characterType)(sample+"\x00"), characterType)
	}
}

func TestCharacters_UnicodeLettersAndDigits(t *testing.T) {
	isUnicode := Characters(UnicodeLettersAndDigits)
	for _, accepted := range []string{"hello", "你好世界", "Компания", "テスト", "شركة", "café", "München", "abc123"} {
		assert.True(t, isUnicode(accepted), accepted)
	}
	for _, rejected := range []string{"hello world", "test<script>", "test()"} {
		assert.False(t, isUnicode(rejected), rejected)
	}

	withSeparators := Characters(UnicodeLettersAndDigits, Spaces, Period, Hyphen)
	for _, accepted := range []string{"My Company 公司", "Москва-Сити", "example.com", "日本語 テスト"} {
		assert.True(t, withSeparators(accepted), accepted)
	}
	assert.False(t, withSeparators("test<script>alert(1)</script>"))
}

func TestCharactersMessage_NamesTheAllowedTypes(t *testing.T) {
	assert.Equal(t, "Name can only contain alpha-numeric,hyphen", CharactersMessage("Name", AlphaNumeric, Hyphen))
}

func TestIsValidSecretPath_ChecksEachFolder(t *testing.T) {
	assert.True(t, IsValidSecretPath("/"))
	assert.True(t, IsValidSecretPath("/app/db_1/prod-2"))
	assert.True(t, IsValidSecretPath("app//db"))
	assert.False(t, IsValidSecretPath("/app/my folder"))
	assert.False(t, IsValidSecretPath("/app/../etc"))
	assert.True(t, IsValidFolderName("folder-1_a"))
	assert.False(t, IsValidFolderName(""))
}

func TestSMBRules(t *testing.T) {
	assert.True(t, IsValidWindowsUsername("svc_account-1.ops"))
	assert.False(t, IsValidWindowsUsername("svc account"))
	assert.True(t, IsValidSMBHost("192.168.1.1"))
	assert.False(t, IsValidSMBHost("host_name"))
	assert.True(t, IsValidSMBDomain("corp_domain.local"))
	for _, dangerous := range []string{"a;b", "a b", "a'b", `a"b`, "a`b", "a|b"} {
		assert.False(t, IsValidSMBPassword(dangerous), dangerous)
		assert.True(t, ContainsDangerousSMBChars(dangerous), dangerous)
	}
	assert.True(t, IsValidSMBPassword("S3cure!Pass#"))
}

func TestIsValidHostname(t *testing.T) {
	for _, accepted := range []string{
		"server01", "server01.corp.example.com", "EC2AMAZ-8V4780K.corp.example.com", "10.0.0.5", "a",
		"1corp.example.com", "corp-1.example.com",
	} {
		assert.True(t, IsValidHostname(accepted), accepted)
	}
	for _, rejected := range []string{
		"", "-leading.example.com", "trailing-.example.com", "under_score.example.com",
		"server01.corp.example.com:5986", "has space", "fe80::1", "corp..example.com",
	} {
		assert.False(t, IsValidHostname(rejected), rejected)
	}

	label := strings.Repeat("a", 61)
	tooLong := strings.Join([]string{label, label, label, label, label}, ".")
	require.Greater(t, len(tooLong), HostnameMaxLength)
	assert.False(t, IsValidHostname(tooLong))
	assert.True(t, IsValidHostname(strings.Join([]string{label, label, label}, ".")))
}

func TestIsUUID(t *testing.T) {
	assert.True(t, IsUUID("3f0c1d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f"))
	assert.True(t, IsUUID("3F0C1D4E-5B6A-1C7D-8E9F-0A1B2C3D4E5F"))
	for _, rejected := range []string{"", "not-a-uuid", "3f0c1d4e5b6a4c7d8e9f0a1b2c3d4e5f", "{3f0c1d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f}", "3f0c1d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5g"} {
		assert.False(t, IsUUID(rejected), rejected)
	}
}

func TestNormalizeEmail(t *testing.T) {
	cases := map[string]string{
		"dave+cu24vk@infisical.example":    "dave@infisical.example",
		"first.last+billing@company.co.uk": "first.last@company.co.uk",
		"first.last@company.com":           "first.last@company.com",
		"first.last@gmail.com":             "firstlast@gmail.com",
		"first.last@googlemail.com":        "firstlast@gmail.com",
		"  First.Last+Tag@GMail.com ":      "firstlast@gmail.com", //nolint:gocritic // the surrounding whitespace is the case under test
		"+tag@company.com":                 "+tag@company.com",
		"...@gmail.com":                    "...@gmail.com",
		"not-an-email":                     "not-an-email",
		"@company.com":                     "@company.com",
		"user@":                            "user@",
	}
	for input, expected := range cases {
		assert.Equal(t, expected, NormalizeEmail(input), input)
	}
	assert.NotEqual(t, NormalizeEmail("first.last@company.com"), NormalizeEmail("firstlast@company.com"))
}

// Variant shapes from a signup-OTP bombing campaign: scattered dots, a random sub-address, and
// gmail/googlemail alternated. Each target's variants must collapse onto one bucket.
func TestNormalizeEmail_CollapsesEveryVariantOntoOneMailbox(t *testing.T) {
	campaigns := map[string][]string{
		"taylorquinn512@gmail.com": {
			"t.a.y.l.or.qu.i.n.n.5.1.2+8bc4e8@googlemail.com", "t.aylor.quinn.512+2996fb@gmail.com",
			"t.a.y.l.o.r.q.u.i.nn.5.1.2+af53f9@gmail.com", "ta.y.lor.q.u.i.n.n.512+1897e0@googlemail.com",
			"taylor.qui.nn512+4fb26f@gmail.com", "tay.l.orquin.n5.12+12b9ac@gmail.com",
			"t.a.y.l.o.r.q.u.i.n.n.5.12+0f7501@googlemail.com", "t.aylo.rqui.nn512+cae036@googlemail.com",
			"taylorq.u.i.n.n.512+685bc4@gmail.com",
		},
		"moragray1990@gmail.com": {"m.o.ra.gr.ay.19.90+889e3f@gmail.com", "m.ora.g.r.a.y.1.9.9.0+170026@gmail.com"},
		"dave@infisical.example": {
			"dave+cu24vk@infisical.example", "dave+sf7yq@infisical.example", "dave+kwyr@infisical.example",
			"dave+qe0u@infisical.example", "dave+dt5pd@infisical.example",
		},
	}
	for mailbox, variants := range campaigns {
		for _, variant := range variants {
			assert.Equal(t, mailbox, NormalizeEmail(variant), variant)
		}
	}
}

func TestIsAliasedEmail(t *testing.T) {
	assert.True(t, IsAliasedEmail("dave+kwyr@infisical.example"))
	assert.True(t, IsAliasedEmail("first.last@gmail.com"))
	assert.False(t, IsAliasedEmail("dave@infisical.example"))
	assert.False(t, IsAliasedEmail("first.last@company.com"))
}

func TestIsDisposableEmail_MatchesOnlyAListedDomain(t *testing.T) {
	assert.True(t, IsDisposableEmail("alice@Mailinator.COM "))
	assert.True(t, IsDisposableEmail("alice@corp.com", " bob@MAILINATOR.com"))
	assert.False(t, IsDisposableEmail("alice@corp.com", "bob@corpmailinator.com"))
	assert.False(t, IsDisposableEmail("no-at-sign"))
	assert.False(t, IsDisposableEmail())
}

func TestCheckEmail(t *testing.T) {
	require.NoError(t, CheckEmail("user@example.com"))

	cases := map[string]string{
		"user@":             "Missing email domain",
		"user@example":      "Invalid email domain",
		"user@-bad.com":     "Invalid email domain",
		"no-at-sign":        "Invalid email domain",
		"@example.com":      "Missing user identifier in email",
		"User@example.com":  "Email contains uppercase characters or leading/trailing whitespace",
		" user@example.com": "Email contains uppercase characters or leading/trailing whitespace", //nolint:gocritic // the leading space is the case under test
	}
	for email, message := range cases {
		var badRequest *errutil.Error
		require.ErrorAs(t, CheckEmail(email), &badRequest, email)
		assert.Equal(t, 400, badRequest.Status, email)
		assert.Equal(t, message, badRequest.Message, email)
	}
}

func TestAllowedEmailDomains(t *testing.T) {
	assert.Equal(t, "example.com, team.example.com", NormalizeAllowedEmailDomains(" @Example.com, example.com,  TEAM.example.com "))

	for _, invalid := range []string{"example", "https://example.com", "example..com", "-example.com", "@", ","} {
		normalized, problems := ParseAllowedEmailDomains(invalid)
		assert.NotEmpty(t, problems, invalid)
		assert.Empty(t, normalized, invalid)
	}

	_, problems := ParseAllowedEmailDomains("example, bad..com")
	assert.Equal(t, []string{"Invalid email domains: example, bad..com"}, problems)
	_, problems = ParseAllowedEmailDomains(",")
	assert.Equal(t, []string{"Enter at least one valid email domain"}, problems)
	_, problems = ParseAllowedEmailDomains(strings.Repeat("averyveryverylongdomainname.example.com,", 7) + "a.example.com")
	assert.Empty(t, problems, "duplicates do not count toward the length")
	var many []string
	for _, prefix := range "abcdefghijklmnopqrstuvwxyz" {
		many = append(many, string(prefix)+"-long-domain-name.example.com")
	}
	_, problems = ParseAllowedEmailDomains(strings.Join(many, ","))
	assert.Equal(t, []string{"Email domains must be 255 characters or fewer"}, problems)

	blank, problems := ParseAllowedEmailDomains("")
	assert.Empty(t, problems)
	assert.Empty(t, blank)
	normalized, problems := ParseAllowedEmailDomains("@Example.com, team.example.com")
	assert.Empty(t, problems)
	assert.Equal(t, "example.com, team.example.com", normalized)
}

func TestMatchesAllowedEmailDomain(t *testing.T) {
	assert.True(t, MatchesAllowedEmailDomain("User@Example.com", "@example.com"))
	assert.False(t, MatchesAllowedEmailDomain("user@team.example.com", "example.com"))
	assert.True(t, MatchesAllowedEmailDomain("anyone@anywhere.io", "  "))

	assert.True(t, MatchesAllowedEmailDomain("user@acme.com", "*.acme.com"))
	assert.True(t, MatchesAllowedEmailDomain("user@sub.team.acme.com", "other.com, *.acme.com"))
	assert.False(t, MatchesAllowedEmailDomain("user@acme.com.evil", "*.acme.com"))
	assert.False(t, MatchesAllowedEmailDomain("user@notacme.com", "*.acme.com"))
	assert.False(t, MatchesAllowedEmailDomain("not-an-email", "acme.com"))
	assert.False(t, MatchesAllowedEmailDomain("a@b@acme.com", "acme.com"))
}

func TestPasswordPolicyCheck_ReportsOneIssuePerMissedRequirement(t *testing.T) {
	require.NoError(t, UserPasswordPolicy.Check("Horse-Battery-7", "password"))

	err := UserPasswordPolicy.Check("short", "body", "password")

	var invalid *errutil.ValidationError
	require.ErrorAs(t, err, &invalid)
	assert.Equal(t, []errutil.Issue{
		{Code: "custom", Message: "Password must contain at least 14 characters", Path: []any{"body", "password"}},
		{Code: "custom", Message: "Password must contain at least 1 number or special character", Path: []any{"body", "password"}},
	}, invalid.Issues)
}

func TestUserPasswordPolicy(t *testing.T) {
	const strong = "Horse-Battery-7"
	assert.Empty(t, UserPasswordPolicy.Problems(strong))

	for _, weak := range []string{
		"Short-7", strong[:len(strong)-2], strings.Repeat("a", 101), "12345678901234!", "abcdefghijklmn",
		"Password!!!!7", "Strong😀😀😀😀7", `Password\escape7`,
	} {
		assert.NotEmpty(t, UserPasswordPolicy.Problems(weak), weak)
	}

	for _, allowed := range []string{"plan.organize7Beta", "user7@example.com", "https://example.com/Secure7", "123-45-6789Strong"} {
		assert.Empty(t, UserPasswordPolicy.Problems(allowed), allowed)
	}

	assert.Empty(t, UserPasswordPolicy.Problems("StrongPassword😀😀😀7"), "three repeats are allowed")
	assert.NotEmpty(t, UserPasswordPolicy.Problems("😀😃😄😁😆😅1a"), "an astral character counts once toward the length")
	assert.Empty(t, UserPasswordPolicy.Problems(strings.Repeat("😀😃", 24)+"😀Aa7"))

	assert.Equal(t, "Password must contain at least 14 characters", UserPasswordPolicy.Problems("Short-7")[0])
}

func TestPKCS12PasswordPolicy(t *testing.T) {
	for _, strong := range []string{"Horse-Battery-7", "Keystore#Pass9x", "密码安全密码安全密码安全-7"} {
		assert.Empty(t, PKCS12PasswordPolicy.Problems(strong), strong)
	}
	weak := map[string]string{
		"too short":                             "Short-7",
		"no number":                             "Horse-Battery-Staple",
		"no special character":                  "HorseBattery7Staple",
		"no letter":                             "1234567890123!",
		"whitespace is not a special character": "Horse Battery 7",
		"repeated characters":                   "Horse-Batttttery-7",
	}
	for reason, password := range weak {
		assert.NotEmpty(t, PKCS12PasswordPolicy.Problems(password), reason)
	}

	assert.Empty(t, UserPasswordPolicy.Problems("HorseBattery7Staple"))
	assert.Equal(t, []string{"Password must contain at least 1 special character"}, PKCS12PasswordPolicy.Problems("HorseBattery7Staple"))
}

func TestPasswordPolicy_SerializesTheContractClientsEvaluate(t *testing.T) {
	encoded, err := json.Marshal(UserPasswordPolicy.Requirements[4])
	require.NoError(t, err)
	assert.JSONEq(t, `{
		"code": "repeatedCharacters",
		"patterns": ["\\s{4,}"],
		"maxConsecutiveCharacters": 3,
		"shouldMatch": false,
		"message": "No more than 3 repeated consecutive characters",
		"validationMessage": "Password cannot contain more than 3 repeated consecutive characters",
		"isPrimary": false
	}`, string(encoded))

	assert.Equal(t, "u", UserPasswordPolicy.Requirements[0].Flags)
	assert.Equal(t, "u", UserPasswordPolicy.Requirements[1].Flags)

	var decoded PasswordPolicy
	all, err := json.Marshal(PKCS12PasswordPolicy)
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(all, &decoded))
	assert.Equal(t, PKCS12PasswordPolicy, decoded)
}

func TestIsFQDN(t *testing.T) {
	assert.True(t, IsFQDN("www.example.com", FQDNOptions{}))
	assert.True(t, IsFQDN("*.example.com", FQDNOptions{AllowWildcard: true}))
	assert.False(t, IsFQDN("*.example.com", FQDNOptions{}))
	assert.False(t, IsFQDN("localhost", FQDNOptions{}))
	assert.True(t, IsFQDN("localhost", FQDNOptions{AllowMissingTLD: true}))
	assert.False(t, IsFQDN("example.123", FQDNOptions{}))
	assert.False(t, IsFQDN("-bad.example.com", FQDNOptions{}))
	assert.False(t, IsFQDN("under_score.example.com", FQDNOptions{}))
	assert.True(t, IsFQDN("under_score.example.com", FQDNOptions{AllowUnderscores: true}))
	assert.False(t, IsFQDN("example.com.", FQDNOptions{}))
	assert.True(t, IsFQDN("example.com.", FQDNOptions{AllowTrailingDot: true}))
	assert.False(t, IsFQDN(strings.Repeat("a", 64)+".example.com", FQDNOptions{}))
	assert.True(t, IsFQDN("xn--bcher-kva.example", FQDNOptions{}))
}

func TestIsValidAzureKeyVaultURL(t *testing.T) {
	for _, accepted := range []string{
		"https://my-vault.vault.azure.net", "https://my-vault.vault.azure.net/", "https://My-Vault.VAULT.AZURE.NET",
	} {
		assert.True(t, IsValidAzureKeyVaultURL(accepted), accepted)
	}
	for _, rejected := range []string{
		"https://evil.com", "http://my-vault.vault.azure.net", "https://my-vault.vault.azure.net.evil.com",
		"https://evil.com/my-vault.vault.azure.net", "https://vault.azure.net.evil.com",
		"https://legit.vault.azure.net@evil.com", "https://vault-azure-net.evil.com", "ftp://my-vault.vault.azure.net",
		"not-a-url", "", "https://vault.azure.net", "https://.vault.azure.net",
		"https://my-vault.vault.azure.net:4443/foo", "https://my-vault.vault.azure.net:8443",
		"https://my-vault.vault.azure.net/certificates", "https://my-vault.vault.azure.net/?foo=bar",
		"https://my-vault.vault.azure.net/#frag", "https://user:pass@my-vault.vault.azure.net",
		"https://foo.bar.vault.azure.net",
	} {
		assert.False(t, IsValidAzureKeyVaultURL(rejected), rejected)
	}
}

func TestIsValidAzureAppConfigurationURL(t *testing.T) {
	for _, accepted := range []string{
		"https://my-store.azconfig.io", "https://My-Store.AZCONFIG.IO", "https://my-store.privatelink.azconfig.io",
	} {
		assert.True(t, IsValidAzureAppConfigurationURL(accepted), accepted)
	}
	for _, rejected := range []string{
		"https://evil.com", "http://my-store.azconfig.io", "https://my-store.azconfig.io.evil.com",
		"https://evil.com/my-store.azconfig.io", "https://my-store.azconfig.io@evil.com",
		"https://user:pass@my-store.azconfig.io", "https://my-store.azconfig.io:8443", "https://my-store.azconfig.io/",
		"https://my-store.azconfig.io/kv", "https://my-store.azconfig.io?label=.azconfig.io",
		"https://my-store.azconfig.io?", "https://my-store.azconfig.io#", "https://azconfig.io",
		"https://foo.bar.azconfig.io", "not-a-url", "",
	} {
		assert.False(t, IsValidAzureAppConfigurationURL(rejected), rejected)
	}
}

func TestIsValidUsernameTemplateCharacters(t *testing.T) {
	assert.True(t, IsValidUsernameTemplateCharacters("{{randomUsername}}"))
	assert.True(t, IsValidUsernameTemplateCharacters(`inf-{{truncate (identity.name) 8}}-{{unixTimestamp | "x"}}`))
	assert.False(t, IsValidUsernameTemplateCharacters("{{randomUsername}};DROP"))
	assert.False(t, IsValidUsernameTemplateCharacters("user@host"))
}

func TestTrimmedOrAbsent(t *testing.T) {
	blank, padded := "   ", "  value "
	assert.Nil(t, TrimmedOrAbsent(nil))
	assert.Nil(t, TrimmedOrAbsent(&blank))
	assert.Equal(t, "value", *TrimmedOrAbsent(&padded))
	assert.Equal(t, "  value ", padded, "the caller's string is left alone")
}

func TestIsAllowedUsernameTemplateExpression(t *testing.T) {
	for _, allowed := range []string{"randomUsername", "unixTimestamp", "identity.name", "dynamicSecret.name", "dynamicSecret.type"} {
		assert.True(t, IsAllowedUsernameTemplateExpression(allowed), allowed)
	}
	for _, refused := range []string{"", "identity.id", "RandomUsername", "replace", "dynamicSecret"} {
		assert.False(t, IsAllowedUsernameTemplateExpression(refused), refused)
	}
}
