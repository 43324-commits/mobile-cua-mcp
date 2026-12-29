@echo off
setlocal
if not exist "%~dp0..\runtime" mkdir "%~dp0..\runtime"
wscript.exe //nologo "%~dp0run-broker-hidden.vbs"
echo Started mobile-cua-mcp Broker (127.0.0.1:19860).
endlocal
