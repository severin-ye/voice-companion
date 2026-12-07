# Compatibility entry: the archived Electron release gate is no longer active.
# Keep one release path and all Flutter/native provenance and data protections.
param([ValidateSet('Windows','Android','All')][string]$Platform='All', [string]$ToolRoot="$env:USERPROFILE/.codex/sumoer-dev", [switch]$PackageOnly, [switch]$BuildOnly)
$ErrorActionPreference='Stop'
& (Join-Path $PSScriptRoot 'build-flutter.ps1') @PSBoundParameters
