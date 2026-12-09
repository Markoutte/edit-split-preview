@echo off
rem Install ESP for the current user. Passes all arguments to install.ps1.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
