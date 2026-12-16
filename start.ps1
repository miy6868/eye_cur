$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
if ($psISE) { throw '일반 PowerShell 창에서 실행하세요. (PowerShell ISE에서는 실행되지 않습니다)' }
if ($PSScriptRoot -match '[^\x00-\x7F]') { throw "폴더 경로에 한글 등 영어가 아닌 글자가 있으면 MediaPipe가 실패합니다. C:\eye_cur 같은 영어 경로로 옮기고 setup.ps1부터 다시 실행하세요. 현재 경로: $PSScriptRoot" }
$env:MPLCONFIGDIR = Join-Path $PSScriptRoot '.cache/matplotlib'
if (-not (Test-Path '.venv/Scripts/python.exe')) { throw './setup.ps1을 먼저 실행하세요.' }
# start.ps1 camera: 휴대폰·태블릿에 띄운 체스판으로 카메라를 잰다(한 번만 하면 된다. 서버는 끄고 실행)
if ($args.Count -gt 0 -and $args[0] -eq 'camera') { & .venv/Scripts/python.exe scripts/calibrate_camera.py @($args | Select-Object -Skip 1); exit $LASTEXITCODE }
& .venv/Scripts/python.exe -m backend.server
