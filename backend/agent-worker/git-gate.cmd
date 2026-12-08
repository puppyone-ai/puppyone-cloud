@echo off
node.exe "%~dp0git-gate.mjs" %*
exit /b %ERRORLEVEL%
