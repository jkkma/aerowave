# Run in a fresh session: pwsh -NoProfile -File tools/checks/tests/windows_tool_regressions.test.ps1
param([string]$ToolsRoot = (Join-Path $PSScriptRoot '../..'))

$ErrorActionPreference = 'Stop'

function Read-ToolAst($Name) {
    $tokens = $null
    $errors = $null
    $path = (Resolve-Path (Join-Path $ToolsRoot $Name)).Path
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
    if ($errors) { throw ($errors -join "`n") }
    return $ast
}

function Get-ToolFunction($Ast, $Name) {
    $Ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $Name }, $true).Extent.Text
}

function Assert-Equal($Actual, $Expected, $Message) {
    if ($Actual -cne $Expected) { throw "$Message (expected '$Expected', got '$Actual')" }
}

function Test-BuildReceipt($Root, $Name, $DirtyBefore, $DirtyAfter, $HeadChanged) {
    $repoRoot = Join-Path $Root $Name
    $gradleRelease = Join-Path $repoRoot 'src-tauri/gen/android/app/build/outputs/apk/release'
    $null = New-Item -ItemType Directory -Force -Path $gradleRelease
    Set-Content (Join-Path $repoRoot 'package.json') '{"version":"1.0.0"}'
    Set-Content (Join-Path $gradleRelease 'output-metadata.json') '{"applicationId":"com.aerowave.radio","elements":[{"versionName":"1.0.0","versionCode":1000000,"outputFile":"app.apk"}]}'
    Set-Content (Join-Path $gradleRelease 'app.apk') 'synthetic APK bytes'

    $state = @{ Commit = 'a' * 40; Dirty = $DirtyBefore }
    $fingerprint = 'C' * 64
    function git {
        $global:LASTEXITCODE = 0
        switch ($args[2]) {
            'rev-parse' { $state.Commit }
            'status' { if ($state.Dirty) { ' M src/app.js' } }
            default { throw "Unexpected Git operation: $args" }
        }
    }
    function npx.cmd {
        $state.Dirty = $DirtyAfter
        if ($HeadChanged) { $state.Commit = 'b' * 40 }
        $global:LASTEXITCODE = 0
    }
    function Get-AerowaveAndroidSigningMaterial { [pscustomobject]@{ CertificateSha256 = $fingerprint } }
    function Invoke-AerowaveWithEnvironment($Variables, $Action) { & $Action }
    function Confirm-ApkTargetAbi($ApkPath, $Target) { 'arm64-v8a' }
    function Get-ApkSigner { 'Invoke-MockApkSigner' }
    function Invoke-MockApkSigner {
        $global:LASTEXITCODE = 0
        "Signer #1 certificate SHA-256 digest: $fingerprint"
    }
    function Confirm-MockApkStartup($ApkPath) {}
    function Join-Path($Path, $ChildPath) {
        if ($ChildPath -eq 'android-check-startup.ps1') { return 'Confirm-MockApkStartup' }
        Microsoft.PowerShell.Management\Join-Path -Path $Path -ChildPath $ChildPath
    }

    $ast = Read-ToolAst 'android-build.ps1'
    . ([ScriptBlock]::Create((Get-ToolFunction $ast 'Get-AndroidBuildSource')))
    . ([ScriptBlock]::Create((Get-ToolFunction $ast 'Publish-VerifiedReleaseApk')))
    $Release = $true
    $Target = 'aarch64'
    $build = $ast.EndBlock.Statements[-1]
    Push-Location $repoRoot # The extracted build block performs the matching Pop-Location.
    try {
        $null = & ([ScriptBlock]::Create($build.Extent.Text))
        if ($HeadChanged) { throw 'A changed HEAD was accepted.' }
    } catch {
        if (-not $HeadChanged -or $_.Exception.Message -notlike '*Source HEAD changed*') { throw }
    }

    $retained = @(Get-ChildItem (Join-Path $repoRoot 'dist/android-release') -Directory)
    Assert-Equal $retained.Count 1 "$Name retained directory count"
    Assert-Equal (Get-Content -Raw (Join-Path $retained[0].FullName 'Aerowave-1.0.0-android-aarch64.apk')).Trim() 'synthetic APK bytes' "$Name retained APK"
    $receiptPath = Join-Path $retained[0].FullName 'manifest.json'
    Assert-Equal (Test-Path -LiteralPath $receiptPath) (-not $HeadChanged) "$Name receipt presence"
    if (-not $HeadChanged) {
        $receipt = Get-Content -Raw -LiteralPath $receiptPath | ConvertFrom-Json
        Assert-Equal $receipt.sourceCommit ('a' * 40) "$Name receipt commit"
        Assert-Equal $receipt.sourceDirty ($DirtyBefore -or $DirtyAfter) "$Name receipt dirty state"
    }
}

function Test-Monitor($Root, $Pids, $ExpectedStatus, $ExpectedExit) {
    $ast = Read-ToolAst 'android-monitor.ps1'
    $track = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.IfStatementAst] -and $node.Extent.Text.StartsWith('if (-not $appPid) {') }, $true)
    $remember = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.IfStatementAst] -and $node.Extent.Text.StartsWith('if ($appPid) { $previousPid') }, $true)
    $final = $ast.EndBlock.Statements[-2].Finally.Statements[0].Body.Statements
    $exitPolicy = $ast.EndBlock.Statements[-1].Extent.Text
    $casePath = Join-Path $Root "$ExpectedStatus.ps1"
    $case = @'
param($OutputDirectory, $Pids)
$utf8 = [Text.UTF8Encoding]::new($false)
$packageName = 'com.aerowave.radio'
$Serial = 'synthetic'
$DurationMinutes = 1
$IntervalSeconds = 30
$counts = [ordered]@{
    samples = 2; adbDisconnected = 0; appMissing = 0; appRestarts = 0; mediaNotPlaying = 0
    comparablePositions = 0; positionAdvanced = 0; audioFlingerTrackPidEvidence = 2
    audioFlingerActiveEvidence = 2; audioFlingerMissingWhilePlaying = 0
}
$previousPid = $null
$runStartUtc = [DateTime]::UtcNow
$stopwatch = [Diagnostics.Stopwatch]::StartNew()
$completed = $true
$recordedIssues = foreach ($appPid in $Pids) {
    $issues = [Collections.Generic.List[string]]::new()
'@
    $case += "`n$($track.Extent.Text)`n$($remember.Extent.Text)`n    `$issues.ToArray()`n}`n"
    $case += (Get-ToolFunction $ast 'Write-MonitorSummary') + "`n"
    $case += (($final | ForEach-Object { $_.Extent.Text }) -join "`n") + "`n"
    $case += "Write-Output `$recordedIssues`n$exitPolicy`nexit 0`n"
    Set-Content -LiteralPath $casePath -Value $case
    $output = & $casePath $Root $Pids
    Assert-Equal $LASTEXITCODE $ExpectedExit 'Monitor exit status'
    $summary = Get-Content -Raw -LiteralPath (Join-Path $Root 'summary.json') | ConvertFrom-Json
    Assert-Equal $summary.status $ExpectedStatus 'Monitor summary status'
    Assert-Equal $summary.counts.appRestarts ([int]($ExpectedExit -ne 0)) 'Monitor restart count'
    Assert-Equal ($output -contains 'app_pid_changed') ($ExpectedExit -ne 0) 'Monitor issue recorded'
}

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text;

namespace AwFind {
    public static class Win {
        public delegate bool EnumProc(IntPtr window, IntPtr data);
        public static bool SetProcessDPIAware() => true;
        public static bool EnumWindows(EnumProc callback, IntPtr data) =>
            callback(new IntPtr(1), data) && callback(new IntPtr(2), data);
        public static uint GetWindowThreadProcessId(IntPtr window, out uint pid) { pid = 800; return 1; }
        public static int GetWindowTextW(IntPtr window, StringBuilder text, int capacity) =>
            text.Append(window.ToInt32() == 1 ? "AEROWAVE" : "OTHER RADIO").Length;
        public static bool GetWindowRect(IntPtr window, out Rectangle rect) { rect = new Rectangle(2, 3, 34, 35); return true; }
    }
}

namespace AeroRegressionShot {
    public static class Win {
        public static string Mode = "";
        public static readonly List<string> Events = new List<string>();
        public static bool PrintWindow(IntPtr window, IntPtr dc, uint flags) {
            Events.Add("print:" + flags);
            if (Mode == "throw") throw new InvalidOperationException("Synthetic capture error");
            return Mode == "true";
        }
    }
    public class Graphics {
        public static Graphics FromImage(Bitmap bitmap) => new Graphics();
        public IntPtr GetHdc() { Win.Events.Add("acquire"); return new IntPtr(7); }
        public void ReleaseHdc(IntPtr dc) { Win.Events.Add("release:" + dc); }
        public void Dispose() { Win.Events.Add("graphics disposed"); }
    }
    public class Bitmap {
        public Bitmap(int width, int height) {}
        public void Save(string path, string format) { File.WriteAllText(path, "synthetic image"); Win.Events.Add("save:" + format); }
        public void Dispose() { Win.Events.Add("bitmap disposed"); }
    }
}
'@

function Test-Finder {
    function Get-Process { [pscustomobject]@{ Id = 800 } }
    . ([ScriptBlock]::Create((Get-ToolFunction (Read-ToolAst 'awwin.ps1') 'Get-AerowaveWindow')))
    Assert-Equal (Get-AerowaveWindow).Handle ([IntPtr]1) 'Finder default title'
    try {
        $null = Get-AerowaveWindow -Title 'ABSENT'
        throw 'Finder returned a stale handle.'
    } catch {
        if ($_.Exception.Message -ne "no window titled 'ABSENT'") { throw }
    }
    Assert-Equal (Get-AerowaveWindow -Title 'OTHER RADIO').Handle ([IntPtr]2) 'Finder subsequent different title'
}

function Test-Capture($Root, $Mode) {
    function Get-AerowaveWindow { [pscustomobject]@{ Handle = [IntPtr]1; Width = 32; Height = 32 } }
    $Out = Join-Path $Root "$Mode.png"
    [IO.File]::WriteAllText($Out, 'previous image bytes')
    [AeroRegressionShot.Win]::Mode = $Mode
    [AeroRegressionShot.Win]::Events.Clear()
    $source = (Read-ToolAst 'shot.ps1').Extent.Text
    $capture = $source.Substring($source.IndexOf('$win = Get-AerowaveWindow'))
    $capture = $capture.Replace('[AwShot.Win]', '[AeroRegressionShot.Win]')
    $capture = $capture.Replace('System.Drawing.Graphics', 'AeroRegressionShot.Graphics')
    $capture = $capture.Replace('System.Drawing.Bitmap', 'AeroRegressionShot.Bitmap')
    $capture = $capture.Replace('[System.Drawing.Imaging.ImageFormat]::Png', "'Png'")
    $success = $Mode -eq 'true'
    try {
        $result = & ([ScriptBlock]::Create($capture))
        if (-not $success) { throw 'Failed capture returned successfully.' }
        Assert-Equal ($result -like '*PrintWindow=True') $true 'Capture success output'
    } catch {
        if ($success -or $_.Exception.Message -notmatch 'PrintWindow failed|Synthetic capture error') { throw }
    }
    $expectedBytes = if ($success) { 'synthetic image' } else { 'previous image bytes' }
    Assert-Equal ([IO.File]::ReadAllText($Out)) $expectedBytes "$Mode capture output bytes"
    $expectedEvents = 'acquire,print:2,release:7,graphics disposed,' + $(if ($success) { 'save:Png,' }) + 'bitmap disposed'
    Assert-Equal ([AeroRegressionShot.Win]::Events -join ',') $expectedEvents "$Mode capture resources"
}

$temp = [IO.Directory]::CreateTempSubdirectory('aerowave-windows-regressions-')
$tempParent = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath([IO.Path]::GetTempPath()))
if ($temp.Parent.FullName -ne $tempParent -or $temp.Name -notlike 'aerowave-windows-regressions-*') {
    throw 'Unexpected location for the regression test directory.'
}
try {
    Test-BuildReceipt $temp.FullName 'head-drift' $false $false $true
    Test-BuildReceipt $temp.FullName 'dirty-to-clean' $true $false $false
    Test-BuildReceipt $temp.FullName 'clean-to-dirty' $false $true $false
    Test-BuildReceipt $temp.FullName 'unchanged-clean' $false $false $false
    Test-Monitor $temp.FullName @('100', '200') 'issues-detected' 2
    Test-Monitor $temp.FullName @('100', '100') 'completed-without-detected-issues' 0
    Test-Finder
    Test-Capture $temp.FullName 'false'
    Test-Capture $temp.FullName 'throw'
    Test-Capture $temp.FullName 'true'
    '10 synthetic PowerShell regression cases passed.'
} finally {
    $temp.Delete($true)
}
