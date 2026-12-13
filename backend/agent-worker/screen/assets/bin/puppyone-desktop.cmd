@echo off
setlocal
rem Lightweight Windows fallback CLI matching Linux puppyone-desktop.
set "BIN_DIR=%PUPPYONE_BIN_DIR%"
if "%BIN_DIR%"=="" set "BIN_DIR=C:\ProgramData\PuppyOne\bin"
set "CUA=%PUPPYONE_CUA_BIN%"
if "%CUA%"=="" set "CUA=%BIN_DIR%\cua-driver.exe"
set "OUT=%TEMP%\puppyone-screen.png"
if "%TEMP%"=="" set "OUT=C:\Windows\Temp\puppyone-screen.png"

if /I "%~1"=="open" (
  if "%~2"=="" (
    echo Usage: puppyone-desktop open ^<url^> 1>&2
    exit /b 2
  )
  call "%BIN_DIR%\puppyone-chromium.cmd" "%~2"
  exit /b %ERRORLEVEL%
)

if /I "%~1"=="screenshot" (
  if not "%~2"=="" set "OUT=%~2"
  call "%BIN_DIR%\cua-driver.cmd" call get_desktop_state "{}" --screenshot-out-file "%OUT%"
  exit /b %ERRORLEVEL%
)

if /I "%~1"=="status" (
  if exist "%CUA%" (
    "%CUA%" --version
    exit /b %ERRORLEVEL%
  )
  echo cua-driver.exe not installed 1>&2
  exit /b 1
)

echo Usage: puppyone-desktop ^<open ^<url^> ^| screenshot [path] ^| status^> 1>&2
exit /b 2
