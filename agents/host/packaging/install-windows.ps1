#Requires -RunAsAdministrator
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('Install', 'Upgrade', 'Uninstall')]
  [string]$Action,
  [string]$Binary,
  [string]$Sha256,
  [string]$Config,
  [string]$EnrolledState,
  [string]$CaFile,
  [switch]$RequireSignature
)
$ErrorActionPreference = 'Stop'
$name = 'KuaHostAgent'
$binDir = Join-Path $env:ProgramFiles 'KuaHostAgent'
$dataDir = Join-Path $env:ProgramData 'KuaHostAgent'
$stateDir = Join-Path $dataDir 'state'
$exe = Join-Path $binDir 'kua-host.exe'
$marker = Join-Path $binDir '.managed'
$installedCa = Join-Path $dataDir 'ca.crt'
# IIS per-site counters are listed only to Administrators and Performance Monitor
# Users (S-1-5-32-558). LocalService (S-1-5-19) joins that group only when the
# configuration enables IIS, and only a membership this installer added is removed.
$perfmonGroup = 'S-1-5-32-558'
$localService = 'S-1-5-19'
$perfmonMarker = Join-Path $dataDir '.perfmon-granted'
$eventSource = "HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\$name"

function Assert-NoLink([string]$Path) {
  if ((Test-Path -LiteralPath $Path) -and ((Get-Item -LiteralPath $Path).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Refusing a reparse-point installation target.'
  }
}
function Set-PrivateDirectory([string]$Path, [string]$ServiceRights) {
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($entry in @(@('S-1-5-18', 'FullControl'), @('S-1-5-32-544', 'FullControl'), @('S-1-5-19', $ServiceRights))) {
    $sid = New-Object Security.Principal.SecurityIdentifier($entry[0])
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, $entry[1], 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
  }
  Set-Acl -LiteralPath $Path -AclObject $acl
}
function Stop-Agent {
  $service = Get-Service -Name $name
  if ($service.Status -ne 'Stopped') {
    Stop-Service -Name $name
    $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20))
  }
}
function Start-Agent {
  Start-Service -Name $name
  (Get-Service -Name $name).WaitForStatus('Running', [TimeSpan]::FromSeconds(20))
  Start-Sleep -Seconds 2
  if ((Get-Service -Name $name).Status -ne 'Running') { throw 'Agent exited during startup.' }
}
foreach ($target in @($binDir, $dataDir, $stateDir, $exe, $marker)) { Assert-NoLink $target }
$existing = Get-Service -Name $name -ErrorAction SilentlyContinue
if ($Action -eq 'Install') {
  if ($existing -or (Test-Path -LiteralPath $binDir) -or (Test-Path -LiteralPath $dataDir)) {
    throw 'Installation targets exist; refusing to replace another installation.'
  }
  if (!(Test-Path -LiteralPath $Config -PathType Leaf) -or !(Test-Path -LiteralPath (Join-Path $EnrolledState 'identity.json') -PathType Leaf)) {
    throw 'Provide a configuration and enrolled identity.'
  }
  Assert-NoLink $Config
  Assert-NoLink (Join-Path $EnrolledState 'identity.json')
  # A private gateway CA is installed next to the configuration, the only caFile it may name.
  $configuredCa = (Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json).caFile
  if ($configuredCa -and [IO.Path]::GetFullPath($configuredCa) -ne [IO.Path]::GetFullPath($installedCa)) { throw "caFile must be $installedCa; pass the CA certificate with -CaFile." }
  if ($configuredCa -and !$CaFile) { throw 'The configuration names caFile; pass the gateway CA certificate with -CaFile.' }
  if ($CaFile) {
    if (!$configuredCa) { throw "A CA certificate was given but the configuration has no caFile; set it to $installedCa." }
    Assert-NoLink $CaFile
    $caText = if (Test-Path -LiteralPath $CaFile -PathType Leaf) { Get-Content -LiteralPath $CaFile -Raw } else { '' }
    if ($caText -notmatch '-----BEGIN CERTIFICATE-----' -or $caText -match 'PRIVATE KEY') {
      throw 'Provide the gateway CA as a PEM certificate file without a private key.'
    }
  }
} elseif (!(Test-Path -LiteralPath $marker) -or (Get-Content -LiteralPath $marker -Raw).Trim() -ne 'kua-host-v1' -or !$existing) {
  throw 'Not a managed KUA host installation.'
}

if ($Action -eq 'Uninstall') {
  Stop-Agent
  & sc.exe delete $name | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Cannot delete the agent service.' }
  Remove-Item -LiteralPath $eventSource
  if (Test-Path -LiteralPath $perfmonMarker) {
    Remove-LocalGroupMember -SID $perfmonGroup -Member $localService -ErrorAction SilentlyContinue
  }
  foreach ($file in @($exe, "$exe.previous", "$exe.next", $marker, (Join-Path $dataDir 'config.json'), $installedCa, $perfmonMarker,
    (Join-Path $stateDir 'identity.json'), (Join-Path $stateDir 'queue.json'), (Join-Path $stateDir 'agent.lock'))) {
    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
  }
  foreach ($directory in @($stateDir, $dataDir, $binDir)) {
    if (@(Get-ChildItem -LiteralPath $directory -Force).Count -ne 0) {
      throw 'Unknown files retained; refusing to remove a nonempty installation directory.'
    }
    Remove-Item -LiteralPath $directory
  }
  Write-Output 'Removed service, configuration and credentials. Revoke its agent ID in KUA separately.'
  return
}

Assert-NoLink $Binary
if (!(Test-Path -LiteralPath $Binary -PathType Leaf) -or $Sha256 -notmatch '^[a-fA-F0-9]{64}$' -or (Get-FileHash -LiteralPath $Binary -Algorithm SHA256).Hash -ne $Sha256) {
  throw 'Provide an agent binary with its trusted SHA-256 digest.'
}
if ($RequireSignature -and (Get-AuthenticodeSignature -LiteralPath $Binary).Status -ne 'Valid') {
  throw 'A valid Authenticode signature is required.'
}
$newVersion = & $Binary version
if ($LASTEXITCODE -ne 0 -or $newVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid agent binary version.' }
if ($Action -eq 'Upgrade') {
  $oldVersion = & $exe version
  if ($LASTEXITCODE -ne 0 -or [version]$newVersion -le [version]$oldVersion) { throw 'Upgrade requires a newer agent version.' }
  Copy-Item -LiteralPath $Binary -Destination "$exe.next"
  Stop-Agent
  Move-Item -LiteralPath $exe -Destination "$exe.previous" -Force
  Move-Item -LiteralPath "$exe.next" -Destination $exe
  try { Start-Agent } catch {
    Stop-Agent
    Move-Item -LiteralPath "$exe.previous" -Destination $exe -Force
    Start-Agent
    throw 'Upgrade failed; the previous binary was restored.'
  }
} else {
  New-Item -ItemType Directory -Path $binDir, $dataDir, $stateDir | Out-Null
  Set-PrivateDirectory $binDir 'ReadAndExecute'
  Set-PrivateDirectory $dataDir 'ReadAndExecute'
  Set-PrivateDirectory $stateDir 'Modify'
  Copy-Item -LiteralPath $Binary -Destination $exe
  Copy-Item -LiteralPath $Config -Destination (Join-Path $dataDir 'config.json')
  if ($CaFile) { Copy-Item -LiteralPath $CaFile -Destination $installedCa }
  Copy-Item -LiteralPath (Join-Path $EnrolledState 'identity.json') -Destination (Join-Path $stateDir 'identity.json')
  Set-Content -LiteralPath $marker -Value 'kua-host-v1' -Encoding ASCII
  New-Item -Path $eventSource -Force | Out-Null
  New-ItemProperty -LiteralPath $eventSource -Name EventMessageFile -Value "$env:SystemRoot\System32\EventCreate.exe" -PropertyType ExpandString -Force | Out-Null
  New-ItemProperty -LiteralPath $eventSource -Name TypesSupported -Value 7 -PropertyType DWord -Force | Out-Null
  $command = "`"$exe`" run -config `"$(Join-Path $dataDir 'config.json')`" -state-dir `"$stateDir`""
  $credential = New-Object Management.Automation.PSCredential('NT AUTHORITY\LocalService', (New-Object Security.SecureString))
  $iisEnabled = (Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json).integrations.iis.enabled -eq $true
  if ($iisEnabled -and !(Get-LocalGroupMember -SID $perfmonGroup | Where-Object { $_.SID.Value -eq $localService })) {
    Add-LocalGroupMember -SID $perfmonGroup -Member $localService
    Set-Content -LiteralPath $perfmonMarker -Value 'added' -Encoding ASCII
  }
  New-Service -Name $name -BinaryPathName $command -DisplayName 'KUA Host Agent' -StartupType Automatic -Credential $credential | Out-Null
  # Restart after a failure, like Restart=on-failure on Linux. A stop that needs the
  # operator (revoked identity) exits cleanly and is not restarted.
  & sc.exe failure $name reset= 86400 actions= restart/10000/restart/30000/restart/60000 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Cannot configure service recovery.' }
  & sc.exe failureflag $name 1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Cannot configure service recovery for error exits.' }
  Start-Agent
}
Write-Output 'Agent is active under LocalService. Verify fresh metrics and self CPU/RSS in KUA.'
