@echo off
setlocal
rem Thin PuppyOne Windows wrapper for cua-driver.exe.
rem Delegates to cua-driver-win.mjs to ensure the desktop layer and per-user
rem cua-driver serve named pipe without cmd.exe JSON quote mangling.
set "NODE_BIN=%PUPPYONE_NODE_BIN%"
if "%NODE_BIN%"=="" set "NODE_BIN=node.exe"
"%NODE_BIN%" "%~dp0cua-driver-win.mjs" %*
exit /b %ERRORLEVEL%
