[CmdletBinding()]
param(
  [ValidatePattern("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")]
  [string]$Template,
  [ValidatePattern("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")]
  [string]$Repository,
  [string]$LocalPath,
  [ValidateSet("private", "internal", "public")]
  [string]$Visibility = "private",
  [string]$ProjectName,
  [string]$DisplayName,
  [string]$Profile,
  [string]$HostUrl,
  [switch]$Authenticate,
  [switch]$InstallPrerequisites,
  [switch]$InstallExtensions
)

$ErrorActionPreference = "Stop"
throw "この旧Template作成入口は停止しています。node <ハーネスを置くフォルダー>/tools/new-project.mjs --target <案件を作るフォルダー> で、履歴のない案件の作成から依存の導入までを行ってください。GitHubリポジトリは作成していません。手順: docs/harness/operations/NEW_PROJECT.md"
