@echo off
title eGT3 Broadcast Server
cd /d "%~dp0server"
if not exist node_modules call npm install --no-audit --no-fund
node server.js
pause
