@echo off
rem Remove ESP for the current user. Passes all arguments to uninstall.ps1.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1" %*
