import { toPowerShellLiteral } from "../pki-sync-host-command-fns";
import {
  IIS_APP_ID,
  WINDOWS_RUN_COMMAND_MAX_CHARS,
  WINDOWS_STORE_MIN_BUILD,
  WINDOWS_STORE_PUT_BACK_BINDING_SECONDS,
  WINDOWS_STORE_PUT_BACK_ENTRY_SECONDS,
  WINDOWS_STORE_SWITCH_DEADLINE_SECONDS
} from "./windows-certificate-store-pki-sync-constants";
import {
  TSealedPfx,
  TWindowsStorePublicKey,
  WINDOWS_STORE_KEY_BITS
} from "./windows-certificate-store-pki-sync-envelope";
import { TWindowsIisBinding } from "./windows-certificate-store-pki-sync-types";

export const STORE_SYNC_RESULT_MARKER = "INFISICAL_STORE_SYNC_RESULT=";

// A certificate in a store is identified by its thumbprint and store together: the same certificate can sit in
// two stores, and HTTP.sys records which one a binding serves from.
export type TStoreCertificateRef = { thumbprint: string; store: string };

export type TStoreInstallInput = {
  pfx: TSealedPfx;
  // The key container the key command created, which the .pfx is sealed for. See buildStoreKeyScript.
  keyName: string;
  thumbprint: string;
  store: string;
  // The name a copy the install imports takes. A copy already in the store keeps its own.
  friendlyName: string;
  allowExport: boolean;
  accounts: string[];
  bindings: TWindowsIisBinding[];
  // The certificate's intermediate CA certificates, base64 DER, for the server's Intermediate Certification
  // Authorities store, so the server sends them with the certificate.
  chain: string[];
};

export type TStoreRemoveInput = {
  retire: TStoreCertificateRef[];
  server?: string;
  // Only report which copies an SSL entry serves, and delete nothing.
  check?: boolean;
};

// Each list holds indexes into the removal's retire list.
export type TStoreSyncResult = {
  // The server the script ran on: its MachineGuid and computer name, lowercased.
  server?: string;
  imported?: boolean;
  deleted: number[];
  // Each with the HTTP.sys entry that still serves it, the application ID of whoever set that entry, and the IIS
  // bindings it serves, as labels.
  stillBound: { index: number; entry: string; appId: string; uses?: string[] }[];
  undeletable: { index: number; reason: string }[];
};

// The server's identity, which every script reports: its MachineGuid and computer name, lowercased.
const SERVER_IDENTITY = String.raw`
$Server = ((Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Cryptography' -ErrorAction SilentlyContinue).MachineGuid, $env:COMPUTERNAME -join '|').ToLower()
`;

// What every script reads with: HTTP.sys entries and IIS bindings, by the keys and names the scripts use.
const PRELUDE_READ = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$IisAppId = '${IIS_APP_ID}'

function Invoke-Netsh([string[]]$NetshArgs) {
  $saved = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $out = (& netsh.exe @NetshArgs 2>&1 | Out-String) } finally { $ErrorActionPreference = $saved }
  return @{ Code = $LASTEXITCODE; Out = $out.Trim() }
}
function Get-IpForBinding($b) { if ($b.ipAddress -eq '*') { return '0.0.0.0' } else { return $b.ipAddress } }
function Get-SslKey($b) {
  if ($b.sni) { return 'hostnameport=' + $b.hostname + ':' + $b.port }
  return 'ipport=' + (Get-IpForBinding $b) + ':' + $b.port
}
function Get-BindingInfo($b) { return $b.ipAddress + ':' + $b.port + ':' + $b.hostname }
function Get-Label($b) {
  $name = 'https ' + $b.ipAddress + ':' + $b.port
  if ($b.hostname) { $name = $name + ' (' + $b.hostname + ')' }
  return $name + ' on site ''' + $b.siteName + ''''
}
# An entry made without a store name has none recorded, and HTTP.sys then serves from My.
function ConvertTo-SslEntry([string]$Text) {
  $hash = [regex]::Match($Text, 'Certificate Hash\s*:\s*([0-9a-fA-F]{40})')
  if (-not $hash.Success) { return $null }
  $store = [regex]::Match($Text, 'Certificate Store Name\s*:\s*(\S+)').Groups[1].Value
  if (-not $store -or $store -eq '(null)') { $store = 'My' }
  $where = [regex]::Match($Text, '(IP|Hostname):port\s*:\s*(\S+)')
  $key = $null
  if ($where.Success) { $key = $where.Groups[1].Value.ToLower() + 'port=' + $where.Groups[2].Value }
  $app = [regex]::Match($Text, 'Application ID\s*:\s*(\{[0-9a-fA-F-]+\})').Groups[1].Value
  $settings = [ordered]@{}
  $inSettings = $false
  foreach ($line in ($Text -split '\r?\n')) {
    if ($line -match '^\s*Extended Propert') { break }
    if ($inSettings -and $line -match '^\s*([^:]+?)\s*:\s*(.*?)\s*$') { $settings[$Matches[1]] = $Matches[2] }
    elseif ($line -match '^\s*Certificate Store Name\s*:') { $inSettings = $true }
  }
  return @{ Thumb = $hash.Groups[1].Value.ToUpper(); Store = $store; Key = $key; AppId = $app; Settings = $settings }
}
# The labels netsh prints are read in English. Output that holds a certificate hash this could not read as an entry,
# as on a server with another display language, stops the run: treating it as no bindings would let a certificate a
# site still serves be deleted.
$UnreadableBindings = 'The HTTPS bindings on ' + $env:COMPUTERNAME + ' could not be read from netsh, so the sync stopped. It reads netsh output in English.'
$HashLine = '(?m):\s*[0-9a-fA-F]{40}\s*$'
function Get-AllSslEntries {
  $r = Invoke-Netsh @('http', 'show', 'sslcert')
  $entries = @(($r.Out -split '(?=IP:port|Hostname:port|Central Certificate Store)') | ForEach-Object { ConvertTo-SslEntry $_ } | Where-Object { $_ })
  if ($r.Code -ne 0 -or $entries.Count -ne [regex]::Matches($r.Out, $HashLine).Count) { throw $UnreadableBindings }
  return $entries
}
function Get-SslEntry([string]$Key) {
  $r = Invoke-Netsh @('http', 'show', 'sslcert', $Key)
  if ($r.Code -ne 0) { return $null }
  $entry = ConvertTo-SslEntry $r.Out
  if (-not $entry -and $r.Out -match $HashLine) { throw $UnreadableBindings }
  return $entry
}
function Get-WebBindingFor($b) {
  return Get-WebBinding -Name $b.siteName -Protocol https | Where-Object { $_.bindingInformation -eq (Get-BindingInfo $b) } | Select-Object -First 1
}
`;

// What the install changes HTTP.sys entries with.
const PRELUDE_WRITE = String.raw`
# The parameter that sets each setting netsh prints, and the value the setting takes when that parameter is left out.
$SslSettingParams = @{
  'Verify Client Certificate Revocation' = 'verifyclientcertrevocation', 'Enabled'
  'Verify Revocation Using Cached Client Certificate Only' = 'verifyrevocationwithcachedclientcertonly', 'Disabled'
  'Usage Check' = 'usagecheck', 'Enabled'
  'Revocation Freshness Time' = 'revocationfreshnesstime', '0'
  'URL Retrieval Timeout' = 'urlretrievaltimeout', '0'
  'Ctl Identifier' = 'sslctlidentifier', '(null)'
  'Ctl Store Name' = 'sslctlstorename', '(null)'
  'DS Mapper Usage' = 'dsmapperusage', 'Disabled'
  'Negotiate Client Certificate' = 'clientcertnegotiation', 'Disabled'
  'Reject Connections' = 'reject', 'Disabled'
  'Disable HTTP2' = 'disablehttp2', 'Not Set'
  'Disable QUIC' = 'disablequic', 'Not Set'
  'Disable TLS1.2' = 'disabletls12', 'Not Set'
  'Disable TLS1.3' = 'disabletls13', 'Not Set'
  'Disable OCSP Stapling' = 'disableocspstapling', 'Not Set'
  'Enable Token Binding' = 'enabletokenbinding', 'Not Set'
  'Log Extended Events' = 'logextendedevents', 'Not Set'
  'Disable Legacy TLS Versions' = 'disablelegacytls', 'Not Set'
  'Enable Session Ticket' = 'enablesessionticket', 'Not Set'
  'Disable Session ID' = 'disablesessionid', 'Not Set'
}
# netsh http update sslcert resets every setting it is not given, so each setting of the entry that is not at its
# default is passed again. One at its default is left out, because older Windows versions don't know every
# parameter. A setting netsh has no parameter for is not kept. After is the entry as an update left it.
function Set-SslCertificate([string]$Key, [string]$CertThumb, [string]$CertStore, $Previous) {
  $verb = 'add'
  $keep = @()
  if ($Previous) {
    $verb = 'update'
    foreach ($l in @($Previous.Settings.Keys)) {
      $p = $SslSettingParams[$l]
      $v = $Previous.Settings[$l]
      if (-not $p -or $v -eq $p[1]) { continue }
      if (@('Enabled', 'Set') -contains $v) { $v = 'enable' } elseif (@('Disabled', 'Not Set') -contains $v) { $v = 'disable' }
      $keep += $p[0] + '=' + $v
    }
  }
  $r = Invoke-Netsh (@('http', $verb, 'sslcert', $Key, ('certhash=' + $CertThumb), ('appid=' + $IisAppId), ('certstorename=' + $CertStore)) + $keep)
  if ($r.Code -eq 0 -and $Previous) { $r.After = Get-SslEntry $Key }
  return $r
}
`;

// Which IIS bindings each HTTP.sys entry serves, for the install's check of what it would switch and the removal
// script's report of what still uses a copy.
const BINDINGS_BY_ENTRY = String.raw`
# Every IIS https binding, by each HTTP.sys entry that serves some of its connections, as if the bindings in Add and
# the entries in NewKeys were there. HTTP.sys takes the entry for the address a connection reaches, else the one for its
# SNI name, else 0.0.0.0's, whatever the binding's SNI setting. A binding on * reaches every address but one where a
# binding with its host name takes the requests.
function Get-HttpsBindingsByEntry($Add, $NewKeys) {
  Import-Module WebAdministration
  $all = @($Add | Where-Object { $_ })
  foreach ($site in @(Get-Website)) {
    foreach ($x in @($site.bindings.Collection)) {
      $m = [regex]::Match($x.bindingInformation, '^(.*):(\d+):(.*)$')
      if ($x.protocol -eq 'https' -and $m.Success) { $all += @{ siteName = $site.name; ipAddress = $m.Groups[1].Value; port = $m.Groups[2].Value; hostname = $m.Groups[3].Value; sni = [bool](([int]$x.sslFlags) -band 1) } }
    }
  }
  $known = @(@(Get-AllSslEntries | ForEach-Object { $_.Key }) + @($NewKeys))
  $byEntry = @{}
  foreach ($b in $all) {
    $p = [string]$b.port
    $at = @($b.ipAddress)
    if ($b.ipAddress -eq '*') {
      $at += @($known | ForEach-Object { if ($_ -match '^ipport=(.+):(\d+)$' -and $Matches[2] -eq $p -and $Matches[1] -ne '0.0.0.0') { $Matches[1] } } | Where-Object { $y = $_; -not ($all | Where-Object { $_.ipAddress -eq $y -and [string]$_.port -eq $p -and $_.hostname -eq $b.hostname }) })
    }
    foreach ($y in $at) {
      $k = 'ipport=' + $y + ':' + $p
      if ($known -notcontains $k) { $k = 'hostnameport=' + $b.hostname + ':' + $p }
      if ($known -notcontains $k -or $k -match '^hostnameport=:') { $k = 'ipport=0.0.0.0:' + $p }
      if (-not $byEntry.ContainsKey($k)) { $byEntry[$k] = @() }
      $byEntry[$k] += $b
    }
  }
  return $byEntry
}
`;

// A copy's private key, for the install, which gives Read on it. A key that doesn't open is one the install replaces
// with a new import.
const KEY_ACCESS = String.raw`
$RsaKeys = [Security.Cryptography.X509Certificates.RSACertificateExtensions]
function Test-UsableKey($c) {
  $ok = $false
  if ($c -and $c.HasPrivateKey) { try { $ok = [bool]$RsaKeys::GetRSAPrivateKey($c) } catch { $ok = $false } }
  $ok
}
function Get-KeyFile($c) {
  $key = $RsaKeys::GetRSAPrivateKey($c)
  if ($key -is [Security.Cryptography.RSACng]) { $n = $key.Key.UniqueName } else { $n = $key.CspKeyContainerInfo.UniqueKeyContainerName }
  Get-ChildItem ($env:ProgramData + '\Microsoft\Crypto\Keys'), ($env:ProgramData + '\Microsoft\Crypto\RSA\MachineKeys') -Filter $n -Force -ErrorAction SilentlyContinue | Select-Object -First 1
}
`;

// The settings' bindings, sent as [siteName, ipAddress, port, hostname, sni].
const BINDINGS_IN = String.raw`
$Bindings = @($In.bindings | Where-Object { $_ } | ForEach-Object { @{ siteName = $_[0]; ipAddress = $_[1]; port = $_[2]; hostname = $_[3]; sni = [bool]$_[4] } })
`;

const REPORT = String.raw`
Write-Output ('${STORE_SYNC_RESULT_MARKER}' + (ConvertTo-Json -InputObject $Result -Compress -Depth 4))
`;

// Step 6, run once after every certificate is in place. A copy HTTP.sys still serves from that store is kept and
// reported with the entry that serves it and the IIS bindings on that entry. On a server other than the one the record
// describes, nothing is deleted.
const REMOVE_STEPS = String.raw`
$Result = @{ deleted = @(); stillBound = @(); undeletable = @() }
${SERVER_IDENTITY}
$Result.server = $Server
# The sync's record describes one server. On another, nothing it names is the sync's own. Only the removal script is
# sent the record's server: an install's key command reports the server first, and the backend sends the install
# nothing the record names.
$retire = @($In.retire)
if ($In.server -and $In.server -ne $Server) { $retire = @() }
$inUse = @()
$servedNow = $null
if (@($retire | Where-Object { $_ }).Count -gt 0) { $inUse = Get-AllSslEntries }
for ($i = 0; $i -lt $retire.Count; $i++) {
  $r = $retire[$i]
  if (-not $r) { continue }
  $bound = @($inUse | Where-Object { $_.Thumb -eq $r.thumbprint -and $_.Store -eq $r.store })
  if ($bound.Count -gt 0) {
    # A server without IIS has no binding to name.
    if (-not $servedNow) { try { $servedNow = Get-HttpsBindingsByEntry @() @() } catch { $servedNow = @{} } }
    foreach ($e in $bound) { $Result.stillBound += @{ index = $i; entry = $e.Key; appId = $e.AppId; uses = @($servedNow[$e.Key] | ForEach-Object { Get-Label $_ }) } }
    continue
  }
  if ($In.check) { continue }
  $path = 'Cert:\LocalMachine\' + $r.store + '\' + $r.thumbprint
  if (Test-Path -LiteralPath $path) {
    # -DeleteKey removes the certificate before its key, and throws when the key can't be opened. Nothing can use such
    # a key, so the certificate is deleted alone if it's still there.
    try { Remove-Item -LiteralPath $path -DeleteKey -ErrorAction Stop }
    catch {
      try { if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -ErrorAction Stop } }
      catch { $Result.undeletable += @{ index = $i; reason = $_.Exception.Message }; continue }
    }
  }
  $Result.deleted += $i
}
`;

// Steps 1 to 5 of a sync: preflight, import, key access, swap, verify. Step 6, deleting what the new certificate
// replaced, runs once afterwards as buildStoreRemoveScript, after every certificate is in place. A failure while
// swapping or verifying puts each binding back the way it was, so the old certificate keeps serving, and names any
// binding that could not be put back.
const INSTALL_STEPS = String.raw`
$Result = @{ imported = $false }
$RunClock = [Diagnostics.Stopwatch]::StartNew()
$Deadline = ${WINDOWS_STORE_SWITCH_DEADLINE_SECONDS}
$OutOfTime = 'The server took too long to switch and check the IIS bindings, so the sync stopped while there was time left to put them back.'
$Thumb = $In.thumbprint
$StoreName = $In.store
${BINDINGS_IN}
# The .pfx arrives sealed for the key the key command made (sealPfxForWindowsStore), which is deleted as soon as it
# has unwrapped the keys. The .pfx is checked and opened here, before anything changes. What opens it goes only to
# .NET methods, never to a cmdlet or a pipeline (module logging records their parameters), a file or the output.
try {
  $ck = [Security.Cryptography.CngKey]::Open($In.keyName, 'Microsoft Software Key Storage Provider', 'MachineKey')
  try { $Keys = [Security.Cryptography.RSACng]::new($ck).Decrypt([Convert]::FromBase64String($In.pfx.key), [Security.Cryptography.RSAEncryptionPadding]::OaepSHA256) }
  finally { $ck.Delete() }
  $data = [Convert]::FromBase64String($In.pfx.data)
  if ([Convert]::ToBase64String([Security.Cryptography.HMACSHA256]::new([byte[]]$Keys[32..63]).ComputeHash($data)) -ne $In.pfx.mac) { throw 'it changed on its way' }
  $Pfx = [Security.Cryptography.Aes]::Create().CreateDecryptor([byte[]]$Keys[0..31], [byte[]]$data[0..15]).TransformFinalBlock($data, 16, $data.Length - 16)
  $PfxPassword = [Convert]::ToBase64String($Keys, 64, $Keys.Length - 64)
} catch { throw ('The server could not open the certificate file Infisical sealed for it: ' + $_.Exception.GetBaseException().Message.Trim().TrimEnd('.') + '. Sync again.') }

function Get-ServedThumbprint($b) {
  $ip = Get-IpForBinding $b
  if ($ip -eq '0.0.0.0') { $ip = '127.0.0.1' }
  $name = if ($b.hostname) { $b.hostname } else { 'localhost' }
  $tcp = New-Object Net.Sockets.TcpClient
  try {
    if (-not $tcp.ConnectAsync($ip, [int]$b.port).Wait(3000)) { return $null }
    $stream = $tcp.GetStream()
    $stream.ReadTimeout = 3000
    $stream.WriteTimeout = 3000
    $ssl = New-Object Net.Security.SslStream($stream, $false, ([Net.Security.RemoteCertificateValidationCallback] { $true }))
    $ssl.AuthenticateAsClient($name)
    return (New-Object "$X509.X509Certificate2" (, $ssl.RemoteCertificate)).Thumbprint.ToUpper()
  } finally { $tcp.Close() }
}

# Step 1: preflight. Nothing on the server changes if any binding fails these checks.
if ($Bindings.Count -gt 0) {
  try { Import-Module WebAdministration } catch { throw ('IIS is not installed on ' + $env:COMPUTERNAME + ', so the sync cannot bind the certificate to a site.') }
  foreach ($b in $Bindings) {
    $label = Get-Label $b
    $site = Get-Website | Where-Object { $_.Name -eq $b.siteName } | Select-Object -First 1
    if (-not $site) { throw ('Site ''' + $b.siteName + ''' was not found on ' + $env:COMPUTERNAME + '.') }
    if ($site.State -ne 'Started') { throw ('Site ''' + $b.siteName + ''' is ' + $site.State + '. Start it in IIS Manager, then sync again.') }
    # A listener on any address counts: HTTP.sys listens on every address by default, so IIS can't serve a binding on
    # this port while another program holds it on one of them, and stops the site when it tries.
    $owner = Get-NetTCPConnection -LocalPort ([int]$b.port) -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -ne 4 } | Select-Object -First 1
    if ($owner) {
      $process = (Get-Process -Id $owner.OwningProcess -ErrorAction SilentlyContinue).ProcessName
      throw ('Port ' + $b.port + ' is in use by ' + $process + ', not IIS, so binding ' + $label + ' cannot serve the certificate.')
    }
    $wb = Get-WebBindingFor $b
    if (-not $wb) {
      $dup = Get-Website | Where-Object { @($_.bindings.Collection | Where-Object { $_.bindingInformation -eq (Get-BindingInfo $b) }).Count -gt 0 } | Select-Object -First 1
      if ($dup) { throw ('Site ''' + $dup.Name + ''' already has a binding on ' + (Get-BindingInfo $b) + ', so binding ' + $label + ' was not created: two bindings with the same IP address, port and host name conflict in IIS, and a site may not start. Change the binding in the sync''s settings or on site ''' + $dup.Name + ''', then sync again.') }
    }
    if ($wb -and (([int]$wb.sslFlags) -band 2)) {
      throw ('Binding ' + $label + ' uses the IIS Centralized Certificate Store. Sync it with a Windows Server sync that writes to the store''s folder instead.')
    }
    if ($wb -and ([bool](([int]$wb.sslFlags) -band 1)) -ne [bool]$b.sni) {
      $inIis = 'off'
      if (([int]$wb.sslFlags) -band 1) { $inIis = 'on' }
      throw ('Binding ' + $label + ' has SNI ' + $inIis + ' in IIS, which differs from this sync''s settings. Change one so they match, then sync again.')
    }
    # Only an entry IIS set is switched. Another program's entry on the port, such as the WinRM listener's, is never
    # taken, even when it holds this certificate: it would be refused on the first renewal anyway.
    $bound = Get-SslEntry (Get-SslKey $b)
    if ($bound -and $bound.AppId -ne $IisAppId) {
      throw ('Binding ' + $label + ' uses certificate ' + $bound.Thumb + ', which another program set (application ID ' + $bound.AppId + '), not IIS. The sync replaces only certificates IIS set. Choose another binding.')
    }
  }
  # Switching an HTTP.sys entry switches every IIS binding on it, so an entry is switched only when each of them is in
  # the settings, or when it already serves this certificate.
  $own = @($Bindings | ForEach-Object { Get-SslKey $_ } | Select-Object -Unique)
  $byEntry = Get-HttpsBindingsByEntry $Bindings $own
  $listed = @($Bindings | ForEach-Object { $_.siteName + '|' + (Get-BindingInfo $_) })
  $outside = @()
  foreach ($k in $own) {
    $e = Get-SslEntry $k
    if ($e -and $e.Thumb -eq $Thumb) { continue }
    $outside += @($byEntry[$k] | Where-Object { $_ -and $listed -notcontains ($_.siteName + '|' + (Get-BindingInfo $_)) } | ForEach-Object { Get-Label $_ })
  }
  if ($outside.Count -gt 0) { throw ('Switching the certificate would also switch binding ' + ($outside -join ', ') + ', which shares an SSL certificate entry with this sync''s bindings. Add it to the sync''s IIS bindings, or turn on SNI, then sync again.') }
}

# Step 2: import the certificate with its key, unless the store already holds it with a key that opens. HasPrivateKey
# only says the certificate points at a key, so a copy whose key is gone or unreadable is replaced.
$X509 = 'Security.Cryptography.X509Certificates'
$store = New-Object "$X509.X509Store" ($StoreName, 'LocalMachine')
$store.Open('ReadWrite')
try {
  $found = $store.Certificates.Find('FindByThumbprint', $Thumb, $false)
  if (-not ($found.Count -gt 0 -and (Test-UsableKey $found[0]))) {
    $name = $In.friendlyName
    if ($found.Count -gt 0) { $name = $found[0].FriendlyName; $store.Remove($found[0]) }
    $flags = 'MachineKeySet, PersistKeySet'
    if ($In.allowExport) { $flags += ', Exportable' }
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($Pfx, $PfxPassword, [Security.Cryptography.X509Certificates.X509KeyStorageFlags]$flags)
    if ($cert.Thumbprint.ToUpper() -ne $Thumb) { throw ('The imported certificate is ' + $cert.Thumbprint + ', not ' + $Thumb + '.') }
    $cert.FriendlyName = $name
    $store.Add($cert)
    $Result.imported = $true
  }
} finally { $store.Close() }

# The intermediate CA certificates go in the Intermediate Certification Authorities store, from which Windows sends
# them with the certificate. They are never deleted: other certificates on the server may need them.
$chain = @($In.chain | Where-Object { $_ })
if ($chain.Count -gt 0) {
  $caStore = New-Object "$X509.X509Store" ('CA', 'LocalMachine')
  $caStore.Open('ReadWrite')
  try {
    foreach ($c in $chain) {
      $ca = New-Object "$X509.X509Certificate2" (, [Convert]::FromBase64String($c))
      if ($caStore.Certificates.Find('FindByThumbprint', $ca.Thumbprint, $false).Count -eq 0) {
        try { $caStore.Add($ca) } catch { throw ('Intermediate CA certificate ' + $ca.Thumbprint + ' could not be added to the Intermediate Certification Authorities store: ' + $_.Exception.Message) }
      }
    }
  } finally { $caStore.Close() }
}

# Step 3: give each listed account Read on the key file. A renewal has a new key file, so this runs every sync.
$accounts = @($In.accounts | Where-Object { $_ })
if ($accounts.Count -gt 0) {
  $keyFile = Get-KeyFile (Get-Item -LiteralPath ('Cert:\LocalMachine\' + $StoreName + '\' + $Thumb))
  if (-not $keyFile) { throw ('The private key file for ' + $Thumb + ' was not found, so key access could not be granted.') }
  $acl = Get-Acl -LiteralPath $keyFile.FullName
  foreach ($a in $accounts) {
    try { $sid = (New-Object Security.Principal.NTAccount($a)).Translate([Security.Principal.SecurityIdentifier]) }
    catch { throw ('Account ''' + $a + ''' was not found, so it could not be given access to the private key.') }
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, 'Read', 'Allow')))
  }
  Set-Acl -LiteralPath $keyFile.FullName -AclObject $acl
}

# Steps 4 and 5: point each binding at the new certificate in HTTP.sys, then confirm it serves it.
$swapped = New-Object Collections.ArrayList
# The time the put-back below may take for what was switched so far. No switch or check starts once it no longer fits
# before the deadline.
$PutBackSeconds = 0
try {
  for ($i = 0; $i -lt $Bindings.Count; $i++) {
    $b = $Bindings[$i]
    $label = Get-Label $b
    $created = $false
    if (-not (Get-WebBindingFor $b)) {
      $sslFlags = 0
      if ($b.sni) { $sslFlags = 1 }
      New-WebBinding -Name $b.siteName -Protocol https -IPAddress $b.ipAddress -Port ([int]$b.port) -HostHeader $b.hostname -SslFlags $sslFlags
      $created = $true
      $PutBackSeconds += ${WINDOWS_STORE_PUT_BACK_BINDING_SECONDS}
    }
    $sslKey = Get-SslKey $b
    $previous = Get-SslEntry $sslKey
    [void]$swapped.Add(@{ Binding = $b; Key = $sslKey; Previous = $previous; Created = $created })
    $same = $previous -and $previous.Thumb -eq $Thumb -and $previous.Store -eq $StoreName
    if (-not $same) { $PutBackSeconds += ${WINDOWS_STORE_PUT_BACK_ENTRY_SECONDS} }
    if ($RunClock.Elapsed.TotalSeconds + $PutBackSeconds -ge $Deadline) { throw $OutOfTime }
    if ($same) { continue }
    $r = Set-SslCertificate $sslKey $Thumb $StoreName $previous
    if ($r.Code -ne 0) { throw ('HTTP.sys did not accept the certificate for binding ' + $label + ': ' + $r.Out) }
  }
  # Each check is bounded, so the rollback below starts in time to finish before the Gateway stops the script.
  foreach ($b in $Bindings) {
    $served = $null
    for ($i = 0; $i -lt 6 -and $served -ne $Thumb; $i++) {
      if ($RunClock.Elapsed.TotalSeconds + $PutBackSeconds -ge $Deadline) { throw $OutOfTime }
      if ($i -gt 0) { Start-Sleep -Milliseconds 500 }
      try { $served = Get-ServedThumbprint $b } catch { $served = $null }
    }
    if ($served -ne $Thumb) {
      $what = 'nothing'
      if ($served) { $what = $served }
      throw ('Binding ' + (Get-Label $b) + ' served ' + $what + ' after the swap instead of ' + $Thumb + '.')
    }
  }
} catch {
  $failure = $_.Exception.Message
  $notRestored = @()
  foreach ($s in $swapped) {
    $name = Get-Label $s.Binding
    $restored = $true
    try {
      if ($s.Previous -and -not ($s.Previous.Thumb -eq $Thumb -and $s.Previous.Store -eq $StoreName)) {
        $r = Set-SslCertificate $s.Key $s.Previous.Thumb $s.Previous.Store $s.Previous
        if ($r.Code -ne 0 -or -not $r.After -or $r.After.Thumb -ne $s.Previous.Thumb) { $restored = $false }
      } elseif (-not $s.Previous) {
        $r = Invoke-Netsh @('http', 'delete', 'sslcert', $s.Key)
        if ($r.Code -ne 0 -and (Get-SslEntry $s.Key)) { $restored = $false }
      }
      if ($restored -and $s.Created) { Get-WebBindingFor $s.Binding | Remove-WebBinding }
    } catch { $restored = $false }
    if (-not $restored) { $notRestored += $name }
  }
  if ($notRestored.Count -gt 0) {
    throw ($failure + ' Not everything could be put back the way it was. Check in IIS Manager: ' + ($notRestored -join ', ') + '.')
  }
  throw ($failure + ' Every binding was put back the way it was.')
}
`;

// The first command of an install reports the Windows build, and on a server the sync supports creates the RSA key
// the install command's .pfx is sealed for and returns only its public key. The key is a machine key that can't be
// exported, named for the sync so a key left by an install that never ran is replaced by the next one, and the
// install command deletes it. The build is read before anything else, and an older server runs only what Windows
// PowerShell 2.0 can, so it gets the backend's refusal and keeps nothing. The script never returns early: the Gateway
// reports a script that does as failed, without its output.
const KEY_BUILD_STEPS = String.raw`
$ErrorActionPreference = 'Stop'
$Build = [int][Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion', 'CurrentBuildNumber', '0')
if ($Build -lt ${WINDOWS_STORE_MIN_BUILD}) { Write-Output ('${STORE_SYNC_RESULT_MARKER}{"build":' + $Build + '}') } else {
`;

const KEY_STEPS = String.raw`
$p = [Security.Cryptography.CngKeyCreationParameters]::new()
$p.KeyCreationOptions = 'MachineKey, OverwriteExistingKey'
$p.ExportPolicy = 'None'
$p.Parameters.Add([Security.Cryptography.CngProperty]::new('Length', [BitConverter]::GetBytes(${WINDOWS_STORE_KEY_BITS}), 'None'))
$k = [Security.Cryptography.RSACng]::new([Security.Cryptography.CngKey]::Create('RSA', $In.keyName, $p)).ExportParameters($false)
${SERVER_IDENTITY}
$Result = @{ build = $Build; modulus = [Convert]::ToBase64String($k.Modulus); exponent = [Convert]::ToBase64String($k.Exponent); server = $Server; present = (Test-Path -LiteralPath ('Cert:\LocalMachine\' + $In.store + '\' + $In.thumbprint)) }
`;

// Comment lines and indentation are dropped before a script is sent, because the Gateway limits a command's length
// (WINDOWS_RUN_COMMAND_MAX_CHARS) and every character left for the certificate and settings counts. None of these
// scripts has a here-string, the one PowerShell construct where a line's leading whitespace matters.
const compact = (script: string) =>
  script
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .join("\n");

const PRELUDE_READ_SENT = compact(PRELUDE_READ);
const PRELUDE_WRITE_SENT = compact(PRELUDE_WRITE);
const BINDINGS_BY_ENTRY_SENT = compact(BINDINGS_BY_ENTRY);
const KEY_ACCESS_SENT = compact(KEY_ACCESS);
const REPORT_SENT = compact(REPORT);
const REMOVE_STEPS_SENT = compact(REMOVE_STEPS);
const INSTALL_STEPS_SENT = compact(INSTALL_STEPS);
const KEY_BUILD_STEPS_SENT = compact(KEY_BUILD_STEPS);
const KEY_STEPS_SENT = compact(KEY_STEPS);

const asInput = (value: unknown) => `$In = ConvertFrom-Json ${toPowerShellLiteral(JSON.stringify(value))}`;

const bindingArrays = (bindings: TWindowsIisBinding[]) =>
  bindings.map((binding) => [
    binding.siteName,
    binding.ipAddress,
    binding.port,
    binding.hostname ?? "",
    binding.sni ? 1 : 0
  ]);

export const buildStoreInstallScript = (input: TStoreInstallInput): string =>
  [
    asInput({
      pfx: input.pfx,
      keyName: input.keyName,
      thumbprint: input.thumbprint,
      store: input.store,
      friendlyName: input.friendlyName,
      allowExport: input.allowExport,
      accounts: input.accounts,
      // Each binding as [siteName, ipAddress, port, hostname, sni]: named fields would take about 50 characters of
      // the script per binding.
      bindings: bindingArrays(input.bindings),
      chain: input.chain
    }),
    PRELUDE_READ_SENT,
    PRELUDE_WRITE_SENT,
    BINDINGS_BY_ENTRY_SENT,
    KEY_ACCESS_SENT,
    // The result is written even when a step fails, so the backend learns whether the copy was imported.
    "try {",
    INSTALL_STEPS_SENT,
    "} finally {",
    REPORT_SENT,
    "}"
  ].join("\n");

export const windowsStoreKeyName = (syncId: string) => `infisical-pki-sync-${syncId}`;

// The HTTP.sys entry a binding uses, as Get-SslKey builds it. Bindings without SNI on one IP and port share it.
export const sslEntryKeyOf = (binding: { ipAddress: string; port: number; hostname?: string; sni: boolean }) =>
  binding.sni
    ? `hostnameport=${(binding.hostname ?? "").toLowerCase()}:${binding.port}`
    : `ipport=${binding.ipAddress === "*" ? "0.0.0.0" : binding.ipAddress}:${binding.port}`;

// The key command is also the install's preflight: it reports the server it runs on and whether the store already holds
// the certificate, so the backend knows whether the install would make the copy the sync's own, and on which server,
// even when the install's own report is lost.
export const buildStoreKeyScript = (input: { keyName: string; thumbprint: string; store: string }): string =>
  [KEY_BUILD_STEPS_SENT, asInput(input), KEY_STEPS_SENT, REPORT_SENT, "}"].join("\n");

const readResultLine = (stdout: string) => {
  const line = stdout
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith(STORE_SYNC_RESULT_MARKER));
  return line ? (JSON.parse(line.slice(STORE_SYNC_RESULT_MARKER.length)) as Record<string, unknown>) : undefined;
};

export type TStoreKeyResult = {
  build: number;
  publicKey?: TWindowsStorePublicKey;
  server?: string;
  // Whether the store held the certificate before the install.
  present?: boolean;
};

export const parseStoreKeyResult = (stdout: string): TStoreKeyResult | undefined => {
  try {
    const parsed = readResultLine(stdout);
    if (!parsed || typeof parsed.build !== "number") return undefined;
    const { modulus, exponent, server, present } = parsed;
    return {
      build: parsed.build,
      ...(typeof modulus === "string" && typeof exponent === "string" ? { publicKey: { modulus, exponent } } : {}),
      ...(typeof server === "string" && server ? { server } : {}),
      ...(typeof present === "boolean" ? { present } : {})
    };
  } catch {
    return undefined;
  }
};

export const buildStoreRemoveScript = (input: TStoreRemoveInput): string =>
  [
    asInput({ retire: input.retire, server: input.server, check: input.check }),
    PRELUDE_READ_SENT,
    BINDINGS_BY_ENTRY_SENT,
    REMOVE_STEPS_SENT,
    REPORT_SENT
  ].join("\n");

// A removal too long for one command (WINDOWS_RUN_COMMAND_MAX_CHARS) is split into several, each holding the indexes of
// the copies it deletes and its script. Each is safe to stop after.
export const planStoreRemoveCommands = (input: TStoreRemoveInput): { retire: number[]; script: string }[] => {
  const scriptFor = (indexes: number[]) =>
    buildStoreRemoveScript({
      retire: indexes.map((index) => input.retire[index]),
      server: input.server,
      check: input.check
    });
  const commands: number[][] = [];
  let current: number[] = [];
  input.retire.forEach((_, index) => {
    const candidate = [...current, index];
    if (current.length === 0 || scriptFor(candidate).length <= WINDOWS_RUN_COMMAND_MAX_CHARS) {
      current = candidate;
      return;
    }
    commands.push(current);
    current = [index];
  });
  if (current.length > 0 || commands.length === 0) commands.push(current);
  return commands.map((retire) => ({ retire, script: scriptFor(retire) }));
};

export const parseStoreSyncResult = (stdout: string): TStoreSyncResult | undefined => {
  try {
    const parsed = readResultLine(stdout);
    if (!parsed) return undefined;
    // PowerShell 5.1 writes a one-element array as a bare value.
    const asIndexes = (value: unknown): number[] => {
      if (Array.isArray(value)) return value.map(Number);
      return value === undefined || value === null ? [] : [Number(value)];
    };
    const asObjects = (value: unknown) =>
      (Array.isArray(value) ? value : [value]).filter(
        (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object"
      );
    const asStrings = (value: unknown) =>
      (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string");
    return {
      server: typeof parsed.server === "string" && parsed.server ? parsed.server : undefined,
      imported: Boolean(parsed.imported),
      deleted: asIndexes(parsed.deleted),
      stillBound: asObjects(parsed.stillBound).map((item) => ({
        index: Number(item.index),
        entry: String(item.entry ?? ""),
        appId: String(item.appId ?? ""),
        ...(item.uses !== undefined ? { uses: asStrings(item.uses) } : {})
      })),
      undeletable: (Array.isArray(parsed.undeletable) ? parsed.undeletable : [parsed.undeletable])
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .map((item) => ({ index: Number(item.index), reason: String(item.reason ?? "") }))
    };
  } catch {
    return undefined;
  }
};
