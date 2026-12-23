@echo off
title eGT3 Broadcast for Le Mans Ultimate
cd /d "%~dp0"
echo.
echo   eGT3 Broadcast for Le Mans Ultimate
echo   Keep this window open while you broadcast. Close it to stop.
echo.
start "" /min cmd /c "timeout /t 3 /nobreak >nul & start http://127.0.0.1:9750/director"
server\egt3-server.exe --lmu server\egt3-lmu-reader.exe --host 127.0.0.1 --overlay overlay --data data
echo.
echo   eGT3 Broadcast has stopped. If the port is in use, close Assetto Corsa or the other eGT3 window first.
pause
