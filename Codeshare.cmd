@echo off
rem Double-click to open the codeshare launcher.
node "%~dp0bin\codeshare.js" %*
if errorlevel 1 pause
