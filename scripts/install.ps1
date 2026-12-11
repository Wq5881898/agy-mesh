#Requires -Version 5.1
<#
.SYNOPSIS
  Install or update agy-mesh on Windows from GitHub.
#>
[CmdletBinding()]
param(
  [string]$RepoUrl = "https://github.com/Wq5881898/agy-mesh.git",
  [string]$Branch = "main",
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "Programs\agy-mesh")
)

$ErrorActionPreference = "Stop"

function Require-Command([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "Required command '$Name' was not found in PATH. Please install it first."
  }
}

Require-Command git
Require-Command node
Require-Command npm

$nodeMajor = [int]((node -p "process.versions.node.split('.')[0]").Trim())
if ($nodeMajor -lt 22) {
  throw "Node.js >= 22 LTS is required (found v$nodeMajor)."
}

$parentDir = Split-Path -Parent $InstallDir
if (-not (Test-Path -LiteralPath $parentDir)) {
  New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
}

if (Test-Path -LiteralPath (Join-Path $InstallDir ".git")) {
  Write-Host "[agy-mesh] Updating existing installation in $InstallDir ..."
  git -C $InstallDir fetch origin $Branch
  git -C $InstallDir checkout $Branch
  git -C $InstallDir pull --ff-only origin $Branch
} else {
  Write-Host "[agy-mesh] Cloning $RepoUrl into $InstallDir ..."
  git clone --branch $Branch --single-branch $RepoUrl $InstallDir
}

Push-Location $InstallDir
try {
  Write-Host "[agy-mesh] Installing dependencies and building..."
  if (Test-Path -LiteralPath "package-lock.json") {
    npm ci
  } else {
    npm install
  }
  npm run build
} finally {
  Pop-Location
}

$binDir = Join-Path $InstallDir "bin"
if (-not (Test-Path -LiteralPath $binDir)) {
  New-Item -ItemType Directory -Path $binDir -Force | Out-Null
}

$cmdWrapper = Join-Path $binDir "agy-mesh.cmd"
$cmdContent = "@echo off`r`nnode `"%~dp0..\dist\src\cli.js`" %*`r`n"
Set-Content -LiteralPath $cmdWrapper -Value $cmdContent -Encoding ASCII

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ([string]::IsNullOrEmpty($userPath)) {
  [Environment]::SetEnvironmentVariable("Path", $binDir, "User")
  Write-Host "[agy-mesh] Added $binDir to User PATH."
} elseif (($userPath -split ';') -notcontains $binDir) {
  [Environment]::SetEnvironmentVariable("Path", "$userPath;$binDir", "User")
  Write-Host "[agy-mesh] Added $binDir to User PATH."
}

$env:Path = "$binDir;$env:Path"
if ($env:AGY_MESH_NO_UP -eq "1") {
  Write-Host "[agy-mesh] Installed successfully! (Skipped auto 'up' because AGY_MESH_NO_UP=1)"
  & $cmdWrapper doctor
} else {
  Write-Host "[agy-mesh] Installed successfully! Bringing node up and joining mesh..."
  & $cmdWrapper up
}
