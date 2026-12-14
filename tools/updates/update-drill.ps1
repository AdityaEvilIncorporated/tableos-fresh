# Windows app update drill (Wave 0 task 0.6), run by the Windows CI job after `npm run build`.
# Builds three signed installers against a local update feed and proves, on a real Windows install:
#   1. 0.1.0 finds 0.1.1, checks its signature, installs it silently and restarts as 0.1.1, notes ready to show;
#   2. an installer signed with another key is refused and nothing changes;
#   3. 0.1.2 (built to fail at start) installs, cannot start, and the app rolls back to 0.1.1 by itself, and never
#      offers 0.1.2 again.
$ErrorActionPreference = 'Stop'
$port = 8790
$work = Join-Path $env:RUNNER_TEMP 'update-drill'
$feed = Join-Path $work 'feed'
$builds = Join-Path $work 'builds'
$dir = Join-Path $work 'TableOS'
$updates = Join-Path $env:APPDATA 'TableOS\updates'
New-Item -ItemType Directory -Force -Path $feed, $builds | Out-Null
Remove-Item -Recurse -Force $updates -ErrorAction SilentlyContinue

$env:UPDATE_SIGNING_KEY = (npx tsx tools/updates/sign-update.ts keygen)
$pub = (npx tsx tools/updates/sign-update.ts public-key)
if (-not $pub) { throw 'No public key' }
$cfgPath = 'dist/desktop/config.json'
$cfgBefore = if (Test-Path $cfgPath) { Get-Content -Raw $cfgPath } else { $null }

function Build-Version([string]$version, [hashtable]$extra) {
  $cfg = @{ updateUrl = "http://127.0.0.1:$port"; updatePublicKey = $pub; updateCheckDelayMs = 3000; updateCheckEveryMs = 10000; updateHealthyMs = 8000 }
  foreach ($k in $extra.Keys) { $cfg[$k] = $extra[$k] }
  $cfg | ConvertTo-Json | Set-Content -Path $cfgPath -Encoding utf8NoBOM
  $out = Join-Path $builds $version
  npx electron-builder --win nsis --publish never "-c.extraMetadata.version=$version" "-c.directories.output=$out" "-c.releaseInfo.releaseNotes=- Drill notes for $version"
  if ($LASTEXITCODE) { throw "Build $version failed" }
  $exe = Join-Path $out "TableOS-Setup-$version.exe"
  npx tsx tools/updates/sign-update.ts sign $exe $version
  if ($LASTEXITCODE) { throw "Signing $version failed" }
  Copy-Item $exe, "$exe.sig" $feed
  Copy-Item (Join-Path $out 'latest.yml') (Join-Path $builds "latest-$version.yml")
}

function Publish([string]$version) {
  Copy-Item (Join-Path $builds "latest-$version.yml") (Join-Path $feed 'latest.yml') -Force
  Write-Host "Feed now offers $version"
}

function Read-Json([string]$file) {
  if (-not (Test-Path $file)) { return $null }
  try { return Get-Content -Raw $file | ConvertFrom-Json } catch { return $null }
}

function Show-Logs {
  Write-Host '--- updater.log'; Get-Content (Join-Path $updates 'updater.log') -ErrorAction SilentlyContinue | Select-Object -Last 80
  Write-Host '--- state.json'; Get-Content (Join-Path $updates 'state.json') -ErrorAction SilentlyContinue
  Write-Host '--- status.json'; Get-Content (Join-Path $updates 'status.json') -ErrorAction SilentlyContinue
  Write-Host '--- processes'; Get-Process | Where-Object { $_.Name -like 'TableOS*' -or $_.Name -like 'Un_*' -or $_.Name -like '*Setup*' } | Format-Table Id, Name, StartTime | Out-String | Write-Host
  Write-Host '--- installed version'; try { & $exeVersion } catch { 'none' }
  Write-Host '--- feed'; Get-Content (Join-Path $work 'feed.log') -ErrorAction SilentlyContinue | Select-Object -Last 40
}

function Wait-For([string]$what, [scriptblock]$test, [int]$seconds = 300) {
  for ($i = 0; $i -lt $seconds; $i += 3) {
    if (& $test) { Write-Host "OK: $what"; return }
    Start-Sleep -Seconds 3
  }
  Show-Logs
  throw "Timed out waiting for: $what"
}

$exeVersion = { (Get-Item (Join-Path $dir 'TableOS.exe')).VersionInfo.ProductVersion }

try {
  Build-Version '0.1.0' @{}
  Build-Version '0.1.1' @{}
  Build-Version '0.1.2' @{ drillFailStart = $true }

  $srv = Start-Process node -ArgumentList 'tools/updates/feed-server.mjs', $feed, $port -PassThru -NoNewWindow -RedirectStandardOutput (Join-Path $work 'feed.log')
  Publish '0.1.1'

  # 1. Install 0.1.0 and start it: it updates itself to 0.1.1.
  $p = Start-Process -FilePath (Join-Path $builds '0.1.0\TableOS-Setup-0.1.0.exe') -ArgumentList '/S', "/D=$dir" -Wait -PassThru
  if ($p.ExitCode -ne 0) { throw "Installer exited with $($p.ExitCode)" }
  if (-not ((& $exeVersion) -like '0.1.0*')) { throw "Installed $(& $exeVersion), expected 0.1.0" }
  Start-Process -FilePath (Join-Path $dir 'TableOS.exe')
  Wait-For 'update to 0.1.1 installed and healthy' {
    $s = Read-Json (Join-Path $updates 'state.json')
    $s -and $s.phase -eq 'idle' -and $s.to -eq '0.1.1' -and $s.from -eq '0.1.0' -and ((& $exeVersion) -like '0.1.1*')
  }
  $s = Read-Json (Join-Path $updates 'state.json')
  if ($s.showNotesFor -ne '0.1.1') { Show-Logs; throw 'Release notes for 0.1.1 are not waiting to show' }
  if (-not ($s.notesByVersion.'0.1.1' -like '*Drill notes for 0.1.1*')) { Show-Logs; throw 'Release notes for 0.1.1 were not kept' }

  # 2. An installer signed with another key is refused.
  $good = Get-Content -Raw (Join-Path $feed 'TableOS-Setup-0.1.2.exe.sig')
  $env:UPDATE_SIGNING_KEY = (npx tsx tools/updates/sign-update.ts keygen)
  npx tsx tools/updates/sign-update.ts sign (Join-Path $builds '0.1.2\TableOS-Setup-0.1.2.exe') '0.1.2'
  Copy-Item (Join-Path $builds '0.1.2\TableOS-Setup-0.1.2.exe.sig') $feed -Force
  Publish '0.1.2'
  Wait-For 'the wrongly signed 0.1.2 is refused' {
    $st = Read-Json (Join-Path $updates 'status.json')
    $st -and $st.stage -eq 'error' -and $st.message -like '*not signed by TableOS*'
  } 180
  Start-Sleep -Seconds 12
  if (-not ((& $exeVersion) -like '0.1.1*')) { Show-Logs; throw "A wrongly signed update was installed: $(& $exeVersion)" }

  # 3. The right signature: 0.1.2 installs, fails at start, and the app goes back to 0.1.1 by itself.
  Set-Content -Path (Join-Path $feed 'TableOS-Setup-0.1.2.exe.sig') -Value $good -NoNewline -Encoding utf8NoBOM
  Wait-For 'rollback from 0.1.2 to 0.1.1' {
    $s = Read-Json (Join-Path $updates 'state.json')
    $s -and $s.phase -eq 'rolled_back' -and ($s.badVersions -contains '0.1.2') -and ((& $exeVersion) -like '0.1.1*')
  } 420
  Wait-For 'the rolled back app runs 0.1.1 and skips 0.1.2' {
    $st = Read-Json (Join-Path $updates 'status.json')
    $st -and $st.current -eq '0.1.1' -and $st.message -like '*0.1.2 did not start on this PC before*'
  } 120
  if (-not (Get-Process -Name 'TableOS' -ErrorAction SilentlyContinue)) { Show-Logs; throw 'TableOS is not running after the rollback' }
  Show-Logs
  Write-Host 'Update drill passed.'
} finally {
  Get-Process -Name 'TableOS' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  if ($srv) { Stop-Process -Id $srv.Id -Force -ErrorAction SilentlyContinue }
  $un = Get-ChildItem $dir -Filter 'Uninstall*.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($un) { Start-Process -FilePath $un.FullName -ArgumentList '/S' -Wait | Out-Null }
  if ($null -ne $cfgBefore) { Set-Content -Path $cfgPath -Value $cfgBefore -NoNewline -Encoding utf8NoBOM } else { Remove-Item $cfgPath -ErrorAction SilentlyContinue }
}
