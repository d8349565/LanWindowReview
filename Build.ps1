#Requires -Version 5.1
param([switch]$Offline, [string]$TargetRoot = (Join-Path ([IO.Path]::GetTempPath()) 'LanWindowReview-build'))

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$target = 'x86_64-pc-windows-gnu'
$rustVersion = "+stable-$target"
$toolRelease = '20261117'
$toolName = "llvm-mingw-$toolRelease-msvcrt-x86_64"
$toolDigest = '17db10bd2c0bcbf55e5e4382475190165d0fc90dfe52ca165a51f1dfb1ca19c8'
$tools = Join-Path $PSScriptRoot '.tools'
$llvm = Join-Path (Join-Path $tools $toolName) 'bin'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$nodeVersion = (& $node -p 'process.version').Trim()
$nodeLicense = Join-Path $tools ("node-$nodeVersion-LICENSE.txt")
$appVersion = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($appVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'The application version must come from package.json.' }
$distribution = Join-Path $PSScriptRoot 'dist'
$releaseName = "LanWindowReview-$appVersion"
$release = Join-Path $distribution $releaseName
$native = Join-Path $release 'bin'
$TargetRoot = [IO.Path]::GetFullPath($TargetRoot)
if ($TargetRoot -match '[^\x20-\x7e]') { throw 'Rust GNU needs an ASCII build path. Supply -TargetRoot with an ASCII directory.' }
if ([version]$nodeVersion.Substring(1) -lt [version]'22.0.0') { throw 'Node.js 22 or newer is required.' }

function Invoke-BuildTool([string]$Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Executable failed (exit $LASTEXITCODE)." }
}

New-Item -ItemType Directory -Path $tools, $native, $TargetRoot -Force | Out-Null
if (!(Test-Path -LiteralPath (Join-Path $llvm 'llvm-dlltool.exe'))) {
    if ($Offline) { throw 'The project-local LLVM-MinGW toolchain is missing. Build once without -Offline.' }
    $archive = Join-Path $tools "$toolName.zip"
    if (!(Test-Path -LiteralPath $archive) -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $toolDigest) {
        Invoke-BuildTool curl.exe @('--fail', '--location', '--silent', '--show-error', '--output', $archive,
            "https://github.com/mstorsjo/llvm-mingw/releases/download/$toolRelease/$toolName.zip")
    }
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $toolDigest) { throw 'LLVM-MinGW SHA-256 did not match.' }
    Invoke-BuildTool tar.exe @('-xf', $archive, '-C', $tools)
}
if (!(Test-Path -LiteralPath $nodeLicense)) {
    $installedLicense = Join-Path ([IO.Path]::GetDirectoryName($node)) 'LICENSE'
    if (Test-Path -LiteralPath $installedLicense) { Copy-Item -LiteralPath $installedLicense -Destination $nodeLicense }
    elseif ($Offline) { throw 'The Node.js license is missing. Build once without -Offline.' }
    else { Invoke-BuildTool curl.exe @('--fail', '--location', '--silent', '--show-error', '--output', $nodeLicense,
        "https://raw.githubusercontent.com/nodejs/node/$nodeVersion/LICENSE") }
}

$rustRoot = & rustc.exe $rustVersion --print sysroot
if ($LASTEXITCODE -ne 0) { throw "Install the Rust toolchain first: rustup toolchain install stable-$target" }
$rustLibraries = Join-Path $rustRoot "lib\rustlib\$target\lib\self-contained"
$priorEnv = @{}
$buildEnv = @{
    PATH = "$llvm;$env:PATH"
    CC_x86_64_pc_windows_gnu = (Join-Path $llvm 'x86_64-w64-mingw32-clang.exe')
    AR_x86_64_pc_windows_gnu = (Join-Path $llvm 'llvm-ar.exe')
    WINDRES = (Join-Path $llvm 'x86_64-w64-mingw32-windres.exe')
    CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = (Join-Path $llvm 'x86_64-w64-mingw32-gcc.exe')
    CARGO_ENCODED_RUSTFLAGS = (@('-C', "dlltool=$(Join-Path $llvm 'llvm-dlltool.exe')", '-C',
        'link-self-contained=yes', "-Lnative=$rustLibraries") -join [char]31)
    CARGO_TARGET_DIR = $TargetRoot
}
foreach ($pair in $buildEnv.GetEnumerator()) {
    $priorEnv[$pair.Key] = [Environment]::GetEnvironmentVariable($pair.Key, 'Process')
    [Environment]::SetEnvironmentVariable($pair.Key, $pair.Value, 'Process')
}

Push-Location -LiteralPath $PSScriptRoot
try {
    $npmFlags = @('ci', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', '.npm-cache')
    if ($Offline) { $npmFlags += '--offline' }
    Invoke-BuildTool npm.cmd $npmFlags

    $parts = @{ media = 'lan-window-media'; rtc = 'lan-window-rtc' }
    foreach ($part in @('media', 'rtc')) {
        $manifest = "$part/Cargo.toml"
        $buildFlags = @($rustVersion, 'build', '--locked', '--release', '--manifest-path', $manifest)
        if ($Offline) { $buildFlags += '--offline' }
        Invoke-BuildTool cargo.exe $buildFlags
        $name = $parts[$part] + '.exe'
        Copy-Item -Force -LiteralPath (Join-Path $TargetRoot "release/$name") -Destination (Join-Path $native $name)
    }

    $appFlags = @($rustVersion, 'build', '--locked', '--release', '--manifest-path', 'app/Cargo.toml')
    if ($Offline) { $appFlags += '--offline' }
    Invoke-BuildTool cargo.exe $appFlags
    $appExe = Join-Path $TargetRoot 'release/LanWindowReview.exe'
    $wv2Loader = Get-ChildItem -LiteralPath (Join-Path $TargetRoot 'release/build') -Directory -Filter 'webview2-com-sys-*' |
        ForEach-Object { Join-Path $_.FullName 'out/x64/WebView2Loader.dll' } |
        Where-Object { Test-Path -LiteralPath $_ } |
        Sort-Object { (Get-Item -LiteralPath $_).LastWriteTimeUtc } -Descending |
        Select-Object -First 1
    if (!$wv2Loader) { throw 'WebView2Loader.dll was not produced by webview2-com-sys.' }
    New-Item -ItemType Directory -Path $release -Force | Out-Null
    Copy-Item -Force -LiteralPath $appExe -Destination (Join-Path $release 'LanWindowReview.exe')
    Copy-Item -Force -LiteralPath $appExe -Destination (Join-Path $PSScriptRoot 'LanWindowReview.exe')
    Copy-Item -Force -LiteralPath $wv2Loader -Destination (Join-Path $release 'WebView2Loader.dll')
    Copy-Item -Force -LiteralPath $wv2Loader -Destination (Join-Path $PSScriptRoot 'WebView2Loader.dll')

    $artifacts = @('Start.cmd', 'tray.ps1', 'host.mjs', 'package.json', 'README.md',
        'host/certificate.ps1', 'host/control.mjs', 'host/library.mjs', 'host/wire.mjs', 'host/startup.mjs',
        'web/index.html', 'web/styles.css', 'web/app.js', 'web/stream.js', 'web/controls.js',
        'web/favicon.ico', 'web/apple-touch-icon.png', 'web/icon-192.png', 'web/logo-64.png')
    New-Item -ItemType Directory -Path $release, (Join-Path $release 'bin'), (Join-Path $release 'node_modules'),
        (Join-Path $release 'host'), (Join-Path $release 'web'),
        (Join-Path $release 'THIRD-PARTY') -Force | Out-Null
    foreach ($asset in $artifacts) { Copy-Item -Force -LiteralPath $asset -Destination (Join-Path $release $asset) }
    Copy-Item -Force -LiteralPath $node -Destination (Join-Path $release 'bin/node.exe')
    Copy-Item -Force -LiteralPath $nodeLicense -Destination (Join-Path $release 'THIRD-PARTY/Node.js.txt')
    Copy-Item -Force -Recurse -LiteralPath 'node_modules/qrcode-generator' -Destination (Join-Path $release 'node_modules')

    $seen = [Collections.Generic.HashSet[string]]::new()
    foreach ($part in @('media', 'rtc', 'app')) {
        $metadata = & cargo.exe $rustVersion metadata --locked --offline --filter-platform $target --format-version 1 --manifest-path "$part/Cargo.toml"
        if ($LASTEXITCODE -ne 0) { throw 'Cargo dependency notices could not be collected.' }
        foreach ($package in (($metadata -join "`n" | ConvertFrom-Json).packages | Where-Object source)) {
            $label = $package.name + '-' + $package.version
            if (!$seen.Add($label)) { continue }
            $licenseFolder = Join-Path $release "THIRD-PARTY/$label"
            New-Item -ItemType Directory -Path $licenseFolder -Force | Out-Null
            [IO.File]::WriteAllText((Join-Path $licenseFolder 'SPDX.txt'), [string]$package.license)
            $dependencySource = [IO.Path]::GetDirectoryName($package.manifest_path)
            Get-ChildItem -File -LiteralPath $dependencySource | Where-Object { $_.Name -match '^(LICEN[CS]E|COPYING|NOTICE)' } |
                ForEach-Object { Copy-Item -Force -LiteralPath $_.FullName -Destination $licenseFolder }
            if ($package.license_file) { Copy-Item -Force -LiteralPath (Join-Path $dependencySource $package.license_file) -Destination $licenseFolder }
        }
    }

    $zip = Join-Path $distribution "$releaseName-Windows-x64.zip"
    Invoke-BuildTool tar.exe @('-a', '-cf', $zip, '-C', $distribution, $releaseName)
    Write-Output $zip
} finally {
    Pop-Location
    foreach ($pair in $priorEnv.GetEnumerator()) { [Environment]::SetEnvironmentVariable($pair.Key, $pair.Value, 'Process') }
}
