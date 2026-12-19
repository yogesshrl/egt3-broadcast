@echo off
title eGT3 Broadcast Demo
cd /d "%~dp0server"
if not exist node_modules call npm install --no-audit --no-fund
start "eGT3 server" cmd /k node server.js
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:9750/?bg=1"
start "" "http://127.0.0.1:9750/director"
node demo.js 2
