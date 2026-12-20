# ForeverLedger cloud snapshots, run by GitHub Actions (.github/workflows/snapshots.yml).
# Continues the auction history the publisher PC handed over, takes a new Blizzard
# snapshot of every WoW: Forever auction house, and publishes Data.lua for everyone.
# Uses the same Blizzard.ps1 / FLCore.cs as the PC updater, taken from the updater bundle it publishes.
$ErrorActionPreference = 'Stop'
$Api = 'https://pkafhevjzphuglmxuxad.supabase.co/functions/v1/fl'
$Files = 'https://pkafhevjzphuglmxuxad.supabase.co/storage/v1/object/public/fl'
Add-Type -AssemblyName System.Net.Http
Add-Type -AssemblyName System.IO.Compression.FileSystem

# GitHub OIDC token: the backend only accepts this repo's main-branch workflow
$oidc = (Invoke-RestMethod -Uri "$($env:ACTIONS_ID_TOKEN_REQUEST_URL)&audience=foreverledger" -Headers @{ Authorization = "bearer $($env:ACTIONS_ID_TOKEN_REQUEST_TOKEN)" }).value
$auth = @{ Authorization = "Bearer $oidc" }

$work = Join-Path $PWD 'work'
$dir = Join-Path $work 's'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$zip = Join-Path $work 'state.zip'

$r = Invoke-WebRequest -Uri "$Api/cloud/state" -Headers $auth -OutFile $zip -SkipHttpErrorCheck -PassThru
if ($r.StatusCode -eq 404) { Write-Host 'No auction history handed over yet - waiting for the publisher PC.'; exit 0 }
if ($r.StatusCode -ne 200) { throw "state download HTTP $($r.StatusCode): $(Get-Content $zip -Raw -ErrorAction SilentlyContinue)" }
[IO.Compression.ZipFile]::ExtractToDirectory($zip, $dir)
$stateDir = Join-Path $dir 'state'
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
# a zip made on Windows may store 'state\house_1.txt' as a flat name: move those into state/
Get-ChildItem $dir -File | Where-Object { $_.Name -like 'state\*' } | ForEach-Object { [IO.File]::Move($_.FullName, (Join-Path $stateDir $_.Name.Substring(6)), $true) }
Write-Host "History loaded: $((Get-ChildItem $stateDir -Filter 'house_*.txt').Count) houses."

# snapshot code: the updater scripts the publisher PC shares with everyone
$code = Join-Path $work 'code'
Invoke-WebRequest -Uri "$Files/updater.zip" -OutFile (Join-Path $work 'updater.zip')
[IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $work 'updater.zip'), $code)
if (-not (Select-String -Path (Join-Path $code 'Blizzard.ps1') -Pattern '\$Token' -Quiet)) { Write-Host 'Shared updater scripts are older than the cloud job - waiting for the publisher PC to share the new ones.'; exit 0 }

$t = Invoke-RestMethod -Uri "$Api/cloud/token" -Headers $auth

$handler = New-Object System.Net.Http.HttpClientHandler
$handler.AutomaticDecompression = [System.Net.DecompressionMethods]::GZip -bor [System.Net.DecompressionMethods]::Deflate
$http = New-Object System.Net.Http.HttpClient($handler)
$http.Timeout = [TimeSpan]::FromMinutes(5)
[void]$http.DefaultRequestHeaders.UserAgent.TryParseAdd('ForeverLedgerCloud/1.0')

$out = Join-Path $dir 'Data.lua'
$log = { param($m) Write-Host $m }
$res = & (Join-Path $code 'Blizzard.ps1') -Root $dir -StateDir $stateDir -Region $t.region -Token $t.token -OutFile $out -Http $http -LogFn $log
if (@($res)[-1] -ne $true) { Write-Host 'No new snapshots since the last run.'; exit 0 }

# save history first, then publish the new Data.lua
Remove-Item $zip
Get-ChildItem $stateDir -Filter '*.tmp' | Remove-Item
[IO.Compression.ZipFile]::CreateFromDirectory($dir, $zip, [IO.Compression.CompressionLevel]::Optimal, $false)
$null = Invoke-RestMethod -Method Post -Uri "$Api/cloud/state" -Headers $auth -InFile $zip -ContentType 'application/zip'
Write-Host "History saved ($([math]::Round((Get-Item $zip).Length / 1MB, 1)) MB)."

$gz = Join-Path $work 'Data.lua.gz'
$in = [IO.File]::OpenRead($out); $fs = [IO.File]::Create($gz)
$g = New-Object IO.Compression.GZipStream($fs, [IO.Compression.CompressionLevel]::Optimal)
$in.CopyTo($g); $g.Dispose(); $fs.Dispose(); $in.Dispose()
$null = Invoke-RestMethod -Method Post -Uri "$Api/cloud/ah" -Headers $auth -InFile $gz -ContentType 'application/gzip'
Write-Host "Published Data.lua for everyone ($([math]::Round((Get-Item $gz).Length / 1KB)) KB)."
