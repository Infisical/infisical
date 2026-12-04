import { toPowerShellLiteral } from "../pki-sync-host-command-fns";
import { IIS_APP_ID } from "./windows-certificate-store-pki-sync-constants";
import { TStoreManagedBinding, TWindowsIisBinding } from "./windows-certificate-store-pki-sync-types";

export const STORE_SYNC_RESULT_MARKER = "INFISICAL_STORE_SYNC_RESULT=";

// A certificate in a store is identified by its thumbprint and store together: the same certificate can sit in
// two stores, and HTTP.sys records which one a binding serves from.
export type TStoreCertificateRef = { thumbprint: string; store: string };

export type TStoreInstallInput = {
  pfxBase64: string;
  // The file the .pfx password was staged in, see buildStoreSecretScript.
  secretFile: string;
  thumbprint: string;
  store: string;
  friendlyName: string;
  allowExport: boolean;
  accounts: string[];
  // Accounts an earlier sync gave key access that are no longer listed.
  revoke: string[];
  bindings: TWindowsIisBinding[];
  // Thumbprints this sync has installed. A binding holding one of these is the sync's to swap.
  managed: string[];
  // Thumbprints this certificate replaces. Every other IIS binding that serves one of them moves to it too.
  replaces: string[];
};

export type TStoreRemoveInput = {
  retire: TStoreCertificateRef[];
  // Bindings the sync set that are no longer in its settings. Each loses the certificate the sync put on it, and
  // is deleted from IIS when the sync created it.
  release: TStoreManagedBinding[];
  managed: string[];
};

// Each list holds indexes into an input list: bindings (createdBindings, unboundBindings), retire (deleted, stillBound, undeletable)
// and release (released).
export type TStoreSyncResult = {
  thumbprint?: string;
  imported?: boolean;
  createdBindings: number[];
  // Bindings that already existed in IIS with no certificate on them.
  unboundBindings: number[];
  deleted: number[];
  stillBound: number[];
  undeletable: { index: number; reason: string }[];
  released: number[];
  // Accounts, as listed in the input, that this run gave Read on the private key. Reported also when the run fails.
  grantedKeyAccess: string[];
};

const PRELUDE = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Result = @{ thumbprint = $In.thumbprint; imported = $false; createdBindings = @(); unboundBindings = @(); deleted = @(); stillBound = @(); undeletable = @(); released = @(); grantedKeyAccess = @() }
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

const REPORT = String.raw`
Write-Output ('${STORE_SYNC_RESULT_MARKER}' + (ConvertTo-Json -InputObject $Result -Compress -Depth 4))
`;

// Step 6, run once after every certificate is in place. Bindings taken out of the sync lose the certificate the
// sync put on them first, so what they held can be deleted in the same run. Only an entry still holding a
// certificate this sync installed is touched. A certificate HTTP.sys still serves from that store is kept, and the
// sync tries again on its next run.
const REMOVE_STEPS = String.raw`
$Managed = @($In.managed | Where-Object { $_ })
$release = @($In.release)
# Read before anything is released: bindings without SNI on one address and port share an HTTP.sys entry, so
# releasing the first would make the rest look as if they never held the sync's certificate.
$heldManaged = @{}
foreach ($b in $release) {
  if (-not $b) { continue }
  $k = Get-SslKey $b
  if (-not $heldManaged.ContainsKey($k)) { $e = Get-SslEntry $k; $heldManaged[$k] = [bool]($e -and ($Managed -contains $e.Thumb)) }
}
for ($i = 0; $i -lt $release.Count; $i++) {
  $b = $release[$i]
  if (-not $b) { continue }
  $key = Get-SslKey $b
  if ($heldManaged[$key]) {
    if (Get-SslEntry $key) {
      $r = Invoke-Netsh @('http', 'delete', 'sslcert', $key)
      if ($r.Code -ne 0) { throw ('HTTP.sys did not remove the certificate from binding ' + (Get-Label $b) + ': ' + $r.Out) }
    }
    if ($b.created) {
      Import-Module WebAdministration
      $wb = Get-WebBindingFor $b
      if ($wb) { $wb | Remove-WebBinding }
    }
  }
  $Result.released += $i
}

$retire = @($In.retire)
$inUse = @()
if (@($retire | Where-Object { $_ }).Count -gt 0) { $inUse = Get-AllSslEntries }
for ($i = 0; $i -lt $retire.Count; $i++) {
  $r = $retire[$i]
  if (-not $r) { continue }
  if (@($inUse | Where-Object { $_.Thumb -eq $r.thumbprint -and $_.Store -eq $r.store }).Count -gt 0) { $Result.stillBound += $i; continue }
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
$Thumb = $In.thumbprint
$StoreName = $In.store
$Bindings = @($In.bindings | Where-Object { $_ })
$Managed = @($In.managed | Where-Object { $_ })
$PfxPassword = Get-Content -LiteralPath $SecretPath -Raw -ErrorAction SilentlyContinue
try { [IO.File]::Delete($SecretPath) } catch { }
if (-not $PfxPassword) { throw 'The password for the certificate file did not reach the server. Sync again.' }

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
    return (New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 (, $ssl.RemoteCertificate)).Thumbprint.ToUpper()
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
    if ($wb -and (([int]$wb.sslFlags) -band 2)) {
      throw ('Binding ' + $label + ' uses the IIS Centralized Certificate Store. Sync it with a Windows Server sync that writes to the store''s folder instead.')
    }
    if ($wb -and ([bool](([int]$wb.sslFlags) -band 1)) -ne [bool]$b.sni) {
      $inIis = 'off'
      if (([int]$wb.sslFlags) -band 1) { $inIis = 'on' }
      throw ('Binding ' + $label + ' has SNI ' + $inIis + ' in IIS, which differs from this sync''s settings. Change one so they match, then sync again.')
    }
    $bound = Get-SslEntry (Get-SslKey $b)
    if ($bound -and $bound.Thumb -ne $Thumb -and -not ($Managed -contains $bound.Thumb)) {
      throw ('Binding ' + $label + ' is bound to a certificate this sync does not manage (' + $bound.Thumb + '). Remove it from the binding in IIS Manager, or choose another binding.')
    }
  }
}

# Step 2: import the certificate with its key, unless the store already holds it with a key that opens. HasPrivateKey
# only says the certificate points at a key, so a copy whose key is gone or unreadable is replaced.
$X509 = 'System.Security.Cryptography.X509Certificates'
$store = New-Object "$X509.X509Store" ($StoreName, 'LocalMachine')
$store.Open('ReadWrite')
try {
  $found = $store.Certificates.Find('FindByThumbprint', $Thumb, $false)
  $usable = $false
  if ($found.Count -gt 0 -and $found[0].HasPrivateKey) {
    try { $usable = [bool][System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($found[0]) } catch { $usable = $false }
  }
  if (-not $usable) {
    if ($found.Count -gt 0) { $store.Remove($found[0]) }
    $flags = [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]'MachineKeySet, PersistKeySet'
    if ($In.allowExport) { $flags = $flags -bor [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::Exportable }
    $cert = New-Object "$X509.X509Certificate2" ([Convert]::FromBase64String($In.pfx), $PfxPassword, $flags)
    if ($cert.Thumbprint.ToUpper() -ne $Thumb) { throw ('The imported certificate is ' + $cert.Thumbprint + ', not ' + $Thumb + '.') }
    $cert.FriendlyName = $In.friendlyName
    $store.Add($cert)
    $Result.imported = $true
  } elseif ($found[0].FriendlyName -ne $In.friendlyName) { $found[0].FriendlyName = $In.friendlyName }
} finally { $store.Close() }

# Step 3: give each listed account Read on the key file, and take it back from accounts an earlier sync listed. A
# renewal has a new key file, so this runs every sync.
$accounts = @($In.accounts | Where-Object { $_ })
$revoke = @($In.revoke | Where-Object { $_ })
if ($accounts.Count -gt 0 -or $revoke.Count -gt 0) {
  $installed = Get-Item -LiteralPath ('Cert:\LocalMachine\' + $StoreName + '\' + $Thumb)
  $key = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($installed)
  if ($key -is [System.Security.Cryptography.RSACng]) { $keyName = $key.Key.UniqueName } else { $keyName = $key.CspKeyContainerInfo.UniqueKeyContainerName }
  $keyFile = Get-ChildItem ($env:ProgramData + '\Microsoft\Crypto\Keys'), ($env:ProgramData + '\Microsoft\Crypto\RSA\MachineKeys') -Filter $keyName -Force -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $keyFile) { throw ('The private key file for ' + $Thumb + ' was not found, so key access could not be granted.') }
  $acl = Get-Acl -LiteralPath $keyFile.FullName
  $SidType = [System.Security.Principal.SecurityIdentifier]
  $FileRule = 'System.Security.AccessControl.FileSystemAccessRule'
  foreach ($a in $revoke) {
    # Windows merged the Read the sync added into any Allow rule the account had, so only the Read rights are taken
    # out, and the account keeps the rest of that rule. An account that no longer exists can't be named, and can't use the key.
    try {
      $sid = (New-Object System.Security.Principal.NTAccount($a)).Translate($SidType)
      [void]$acl.RemoveAccessRule((New-Object $FileRule($sid, 'Read', 'Allow')))
    } catch {
      $e = $_.Exception
      if ($e -is [System.Management.Automation.MethodInvocationException] -and $e.InnerException) { $e = $e.InnerException }
      if ($e -is [System.Security.Principal.IdentityNotMappedException]) { continue }
      throw ('Access to the private key could not be removed from account ''' + $a + ''': ' + $e.Message.TrimEnd('.') + '. Sync again.')
    }
  }
  # An account whose own rules on the key already allow Read gets nothing and is not reported, so the sync never
  # records it and never takes that Read away. Inherited rules don't count: they can change without the key file.
  $grant = @()
  foreach ($a in $accounts) {
    try { $sid = (New-Object System.Security.Principal.NTAccount($a)).Translate($SidType) }
    catch { throw ('Account ''' + $a + ''' was not found, so it could not be given access to the private key.') }
    $rule = New-Object $FileRule($sid, 'Read', 'Allow')
    $granted = [int]$rule.FileSystemRights
    $held = 0
    $acl.GetAccessRules($true, $false, $SidType) | Where-Object { $_.IdentityReference -eq $sid -and $_.AccessControlType -eq 'Allow' } | ForEach-Object { $held = $held -bor [int]$_.FileSystemRights }
    if (($held -band $granted) -eq $granted) { continue }
    $acl.AddAccessRule($rule)
    $grant += $a
  }
  Set-Acl -LiteralPath $keyFile.FullName -AclObject $acl
  foreach ($a in $grant) { $Result.grantedKeyAccess += $a }
}

# Steps 4 and 5: point each binding at the new certificate in HTTP.sys, then confirm it serves it.
$swapped = New-Object System.Collections.ArrayList
# Read before anything is switched: bindings without SNI on one address and port share an HTTP.sys entry, so the
# first one switched would make the rest look as if they already held a certificate.
$hadCertificate = @{}
foreach ($b in $Bindings) { $k = Get-SslKey $b; if (-not $hadCertificate.ContainsKey($k)) { $hadCertificate[$k] = [bool](Get-SslEntry $k) } }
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
      $Result.createdBindings += $i
    }
    $sslKey = Get-SslKey $b
    $previous = Get-SslEntry $sslKey
    if (-not $created -and -not $hadCertificate[$sslKey]) { $Result.unboundBindings += $i }
    [void]$swapped.Add(@{ Binding = $b; Key = $sslKey; Previous = $previous; Created = $created })
    if ($previous -and $previous.Thumb -eq $Thumb -and $previous.Store -eq $StoreName) { continue }
    $r = Set-SslCertificate $sslKey $Thumb $StoreName $previous
    if ($r.Code -ne 0) { throw ('HTTP.sys did not accept the certificate for binding ' + $label + ': ' + $r.Out) }
  }
  # Every other IIS binding that serves a certificate this one replaces moves to it as well, so a renewal reaches each
  # binding that used the old certificate, not only the ones in the sync's settings. Bindings of other programs (an
  # entry with another application ID, such as WinRM's) are left alone.
  $configuredKeys = @($Bindings | ForEach-Object { Get-SslKey $_ })
  $Replaces = @($In.replaces | Where-Object { $_ })
  $sslEntries = @()
  if ($Replaces.Count -gt 0) { $sslEntries = Get-AllSslEntries }
  foreach ($e in $sslEntries) {
    if (-not $e.Key -or $e.AppId -ne $IisAppId -or ($configuredKeys -contains $e.Key) -or -not ($Replaces -contains $e.Thumb)) { continue }
    if ($e.Thumb -eq $Thumb -and $e.Store -eq $StoreName) { continue }
    [void]$swapped.Add(@{ Binding = $null; Key = $e.Key; Previous = $e; Created = $false })
    $name = $e.Key -replace '^(ipport|hostnameport)=', ''
    $r = Set-SslCertificate $e.Key $Thumb $StoreName $e
    if ($r.Code -ne 0 -or -not $r.After -or $r.After.Thumb -ne $Thumb) { throw ('HTTP.sys did not accept the certificate for binding ' + $name + ': ' + $r.Out) }
  }
  # Every wait here is bounded and the whole check gets 60 seconds, so the rollback below starts
  # before the Gateway's 90-second limit stops the script.
  $verifyClock = [Diagnostics.Stopwatch]::StartNew()
  foreach ($b in $Bindings) {
    $served = $null
    for ($i = 0; $i -lt 6 -and $served -ne $Thumb -and $verifyClock.Elapsed.TotalSeconds -lt 60; $i++) {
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
    $name = ($s.Key -replace '^(ipport|hostnameport)=', '')
    if ($s.Binding) { $name = Get-Label $s.Binding }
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

// Where the .pfx password waits between the two commands of an install: a file in the connection account's own
// profile, which only that account, SYSTEM and administrators can read. Each install names a new file, and the
// staging command fails rather than write into one that exists. A shell with no profile of its own gets the default
// profile, which every user can read, so the staging command refuses to run there.
const SECRET_PATH = String.raw`
$SecretPath = $env:LOCALAPPDATA + '\Temp\' + $In.secretFile
`;

const STAGE_SECRET_STEPS = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$DefaultProfile = [Environment]::ExpandEnvironmentVariables((Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList').Default)
if (-not $env:LOCALAPPDATA -or $env:USERPROFILE -eq $DefaultProfile) { throw ('The connection account has no profile of its own on ' + $env:COMPUTERNAME + ', so the server has nowhere private to hold the certificate file''s password.') }
try { New-Item -ItemType File -Path $SecretPath -Value $In.secret | Out-Null }
catch { throw ('The server could not save the certificate file''s password: ' + $_.Exception.Message) }
$Result = @{}
`;

const asInput = (value: unknown) => `$In = ConvertFrom-Json ${toPowerShellLiteral(JSON.stringify(value))}`;

export const buildStoreInstallScript = (input: TStoreInstallInput): string =>
  [
    asInput({
      pfx: input.pfxBase64,
      secretFile: input.secretFile,
      thumbprint: input.thumbprint,
      store: input.store,
      friendlyName: input.friendlyName,
      allowExport: input.allowExport,
      accounts: input.accounts,
      revoke: input.revoke,
      bindings: input.bindings.map((binding) => ({
        siteName: binding.siteName,
        ipAddress: binding.ipAddress,
        port: binding.port,
        hostname: binding.hostname ?? "",
        sni: binding.sni
      })),
      managed: input.managed,
      replaces: input.replaces
    }),
    SECRET_PATH,
    PRELUDE,
    // The result is written even when a step fails, so a key access grant made before the failure is still recorded.
    "try {",
    INSTALL_STEPS,
    "} finally {",
    REPORT,
    "}"
  ].join("\n");

// Windows writes a script to the PowerShell event log, with no logging policy set, when it names the .NET classes the
// install needs, and that log is readable beyond administrators. So the .pfx password never travels in the install
// script: this command, which names none of them, leaves it in a file in the connection account's profile (see
// SECRET_PATH), and the install script reads and deletes it. Keep certificate code out of this script.
export const buildStoreSecretScript = (input: { secretFile: string; secret: string }): string =>
  [asInput(input), SECRET_PATH, STAGE_SECRET_STEPS, REPORT].join("\n");

export const buildStoreRemoveScript = (input: TStoreRemoveInput): string =>
  [
    asInput({
      thumbprint: "",
      retire: input.retire,
      release: input.release.map((binding) => ({
        siteName: binding.siteName,
        ipAddress: binding.ipAddress,
        port: binding.port,
        hostname: binding.hostname ?? "",
        sni: binding.sni,
        created: binding.created
      })),
      managed: input.managed
    }),
    PRELUDE,
    REMOVE_STEPS,
    REPORT
  ].join("\n");

export const parseStoreSyncResult = (stdout: string): TStoreSyncResult | undefined => {
  const line = stdout
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith(STORE_SYNC_RESULT_MARKER));
  if (!line) return undefined;
  try {
    const parsed = JSON.parse(line.slice(STORE_SYNC_RESULT_MARKER.length)) as Record<string, unknown>;
    // PowerShell 5.1 writes a one-element array as a bare value.
    const asIndexes = (value: unknown): number[] => {
      if (Array.isArray(value)) return value.map(Number);
      return value === undefined || value === null ? [] : [Number(value)];
    };
    return {
      thumbprint: typeof parsed.thumbprint === "string" ? parsed.thumbprint : undefined,
      imported: Boolean(parsed.imported),
      createdBindings: asIndexes(parsed.createdBindings),
      unboundBindings: asIndexes(parsed.unboundBindings),
      deleted: asIndexes(parsed.deleted),
      stillBound: asIndexes(parsed.stillBound),
      undeletable: (Array.isArray(parsed.undeletable) ? parsed.undeletable : [parsed.undeletable])
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .map((item) => ({ index: Number(item.index), reason: String(item.reason ?? "") })),
      released: asIndexes(parsed.released),
      grantedKeyAccess: (Array.isArray(parsed.grantedKeyAccess)
        ? parsed.grantedKeyAccess
        : [parsed.grantedKeyAccess]
      ).filter((account): account is string => typeof account === "string")
    };
  } catch {
    return undefined;
  }
};
