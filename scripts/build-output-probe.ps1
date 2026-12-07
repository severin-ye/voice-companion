param([Parameter(Mandatory=$true)][string]$OutputDirectory)
$ErrorActionPreference='Stop'
$taskRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$output=[IO.Path]::GetFullPath($OutputDirectory)
if(!$output.Contains('\.runtime\')) { throw 'Explicit private runtime output directory required' }
New-Item -ItemType Directory -Path $output -Force | Out-Null
$msvc='C:/Program Files (x86)/Microsoft Visual Studio/2022/BuildTools/VC/Tools/MSVC/14.44.35207'
$sdk='C:/Program Files (x86)/Windows Kits/10'
$sdkVersion='10.0.26100.0'
$arguments=@('/nologo','/std:c++17','/EHsc','/W4','/WX','/DUNICODE','/D_UNICODE','/DNOMINMAX',"/I$msvc/include","/I$sdk/Include/$sdkVersion/ucrt","/I$sdk/Include/$sdkVersion/shared","/I$sdk/Include/$sdkVersion/um","/I$sdk/Include/$sdkVersion/winrt")
$arguments+=('/Fo'+(Join-Path $output 'output-probe.obj'))
$arguments+=('/Fe'+(Join-Path $output 'output-probe.exe'))
$arguments+=@((Join-Path $taskRoot 'client/windows/runner/audio_output_probe.cpp'),'/link',"/LIBPATH:$msvc/lib/x64","/LIBPATH:$sdk/Lib/$sdkVersion/um/x64","/LIBPATH:$sdk/Lib/$sdkVersion/ucrt/x64",'ole32.lib','uuid.lib')
& "$msvc/bin/Hostx64/x64/cl.exe" @arguments
if($LASTEXITCODE -ne 0) { throw 'Output meter compilation failed' }
