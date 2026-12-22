# TwinSetup installer for Windows 10 and 11. One line, in PowerShell:
#   irm https://raw.githubusercontent.com/jatsrahul/twinsetup/main/install.ps1 | iex
# With options:
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/jatsrahul/twinsetup/main/install.ps1))) <options>
# Everything goes in %USERPROFILE%\.twinsetup. Administrator rights are not needed.

& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    $Tool = 'twinsetup'
    $Cmd = 'twinsetup'
    $HomeDir = Join-Path $env:USERPROFILE ".$Tool"
    $App = Join-Path $HomeDir 'app'
    $Bin = Join-Path $HomeDir 'bin'
    $NodeVersion = 'v22.21.1'
    function Say([string]$Text) { Write-Host "==> $Text" }

    if ($env:OS -ne 'Windows_NT') { throw 'This installer is for Windows. On a Mac use install.sh (see the README).' }
    New-Item -ItemType Directory -Force -Path $Bin | Out-Null
    $Tmp = Join-Path ([IO.Path]::GetTempPath()) ("$Tool-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $Tmp | Out-Null

    # 1. Node.js: use the one on this PC if it is recent, else a private copy.
    $Node = $null
    $found = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) {
        $v = & $found.Source --version
        if ($v -match '^v(\d+)\.' -and [int]$Matches[1] -ge 18) { $Node = $found.Source }
    }
    $private = Join-Path $HomeDir 'node\node.exe'
    if (-not $Node -and (Test-Path $private)) { $Node = $private }
    if (-not $Node) {
        Say 'Getting a private copy of Node.js (nothing else on this PC changes)'
        $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
        $name = "node-$NodeVersion-win-$arch"
        $zip = Join-Path $Tmp "$name.zip"
        Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/$NodeVersion/$name.zip" -OutFile $zip
        $sums = Join-Path $Tmp 'sums.txt'
        Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/$NodeVersion/SHASUMS256.txt" -OutFile $sums
        $want = (Get-Content $sums | Where-Object { $_ -like "* $name.zip" }) -replace '\s.*$', ''
        $got = (Get-FileHash $zip -Algorithm SHA256).Hash
        if (-not $want -or $want -ne $got) { throw 'The Node.js download did not match its checksum.' }
        Expand-Archive -Path $zip -DestinationPath $Tmp -Force
        New-Item -ItemType Directory -Force -Path (Join-Path $HomeDir 'node') | Out-Null
        Copy-Item -Path (Join-Path $Tmp "$name\*") -Destination (Join-Path $HomeDir 'node') -Recurse -Force
        $Node = $private
    }

    # 2. The app: from this folder when run inside a clone, else from GitHub.
    $Src = $null
    if ($PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot 'cli.mjs'))) { $Src = $PSScriptRoot }
    if (-not $Src) {
        Say 'Downloading TwinSetup'
        $zip = Join-Path $Tmp 'app.zip'
        Invoke-WebRequest -UseBasicParsing "https://codeload.github.com/jatsrahul/$Tool/zip/refs/heads/main" -OutFile $zip
        Expand-Archive -Path $zip -DestinationPath $Tmp -Force
        $Src = Join-Path $Tmp "$Tool-main"
    }
    if ($Src -ne $App) {
        New-Item -ItemType Directory -Force -Path $App | Out-Null
        Get-ChildItem -Path $Src -Force | Where-Object { $_.Name -notin '.git', 'node_modules' } |
            Copy-Item -Destination $App -Recurse -Force
    }

    # 3. The command.
    $shim = "@echo off`r`n`"$Node`" `"$App\cli.mjs`" %*`r`n"
    [IO.File]::WriteAllText((Join-Path $Bin "$Cmd.cmd"), $shim, (New-Object Text.UTF8Encoding $false))
    # Read the raw value, so entries such as %USERPROFILE%\... stay as they are.
    $envKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    $userPath = [string]$envKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if (($userPath -split ';') -notcontains $Bin) {
        $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        if ($envKey.GetValueNames() -contains 'Path') { $kind = $envKey.GetValueKind('Path') }
        $joined = $Bin
        if ($userPath) { $joined = $userPath.TrimEnd(';') + ';' + $Bin }
        $envKey.SetValue('Path', $joined, $kind)
        # Setting and clearing any variable tells open programs that PATH changed.
        [Environment]::SetEnvironmentVariable('TOOL_PATH_REFRESH', '1', 'User')
        [Environment]::SetEnvironmentVariable('TOOL_PATH_REFRESH', $null, 'User')
    }
    $envKey.Close()
    if (($env:Path -split ';') -notcontains $Bin) { $env:Path = "$env:Path;$Bin" }

    # 4. Hand over to the app.
    & $Node (Join-Path $App 'cli.mjs') install @args
    if ($LASTEXITCODE -ne 0) { throw "TwinSetup setup did not finish (code $LASTEXITCODE)." }
} @args
