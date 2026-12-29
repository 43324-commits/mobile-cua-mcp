@echo off
setlocal
set "PYTHON_BIN=%MOBILE_CUA_PYTHON%"
if "%PYTHON_BIN%"=="" set "PYTHON_BIN=python"
"%PYTHON_BIN%" "%~dp0..\python\ios_bridge.py"
endlocal
