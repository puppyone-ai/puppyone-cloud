@echo off
setlocal enabledelayedexpansion
rem Thin PuppyOne Windows wrapper for cua-driver.exe.
rem Ensures the Windows desktop layer is prepared via \\.\pipe\puppyone-layers-helper
rem when available, then delegates directly to cua-driver.exe.

set "BIN=%PUPPYONE_CUA_BIN%"
if "%BIN%"=="" set "BIN=C:\ProgramData\PuppyOne\bin\cua-driver.exe"
set "ENSURE_CLIENT=%PUPPYONE_ENSURE_CLIENT%"
if "%ENSURE_CLIENT%"=="" set "ENSURE_CLIENT=C:\ProgramData\PuppyOne\agent\layers\ensure-client.mjs"
set "NODE_BIN=%PUPPYONE_NODE_BIN%"
if "%NODE_BIN%"=="" set "NODE_BIN=node.exe"
set "WAIT_SECONDS=%PUPPYONE_DESKTOP_WAIT_SECONDS%"
if "%WAIT_SECONDS%"=="" set "WAIT_SECONDS=100"

if "%~1"=="" (
  "%BIN%"
  exit /b %ERRORLEVEL%
)

set "SUBCMD=%~1"
set "NEED_ENSURE=0"
if /I "%SUBCMD%"=="call" set "NEED_ENSURE=1"
if /I "%SUBCMD%"=="status" set "NEED_ENSURE=1"
if /I "%SUBCMD%"=="sessions" set "NEED_ENSURE=1"

if "%NEED_ENSURE%"=="1" (
  if not "%PUPPYONE_SKIP_ENSURE%"=="1" (
    if exist "%ENSURE_CLIENT%" (
      "%NODE_BIN%" "%ENSURE_CLIENT%" desktop --wait "%WAIT_SECONDS%" --if-helper-available
      if errorlevel 1 exit /b !ERRORLEVEL!
    )
  )
)

rem Check whether caller explicitly specified --socket or --direct without splitting JSON args
set "RAW=%*"
set "HAS_MODE=0"
if /I not "%RAW:--socket=%"=="%RAW%" set "HAS_MODE=1"
if /I not "%RAW:--direct=%"=="%RAW%" set "HAS_MODE=1"

if /I "%SUBCMD%"=="call" if "%HAS_MODE%"=="0" if not "%~2"=="" (
  set "REST=%RAW:* =%"
  if not "%PUPPYONE_CUA_SOCKET%"=="" (
    "%BIN%" call --socket "%PUPPYONE_CUA_SOCKET%" !REST!
    exit /b !ERRORLEVEL!
  )
  "%BIN%" call --direct !REST!
  exit /b !ERRORLEVEL!
)

"%BIN%" %*
exit /b %ERRORLEVEL%
