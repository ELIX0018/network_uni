@echo off
chcp 65001 >nul 2>&1
title NetStar - Network Constellation

:: Check if netstar.exe exists
if not exist "%~dp0netstar.exe" (
    echo.
    echo   netstar.exe not found. Building first...
    echo.

    where go >nul 2>&1
    if %errorlevel% neq 0 (
        echo   [ERROR] Go is not installed. Please run build.bat first.
        pause
        exit /b 1
    )

    cd /d "%~dp0"
    go mod tidy 2>nul
    set CGO_ENABLED=0
    set GOOS=windows
    set GOARCH=amd64
    go build -ldflags="-s -w" -o netstar.exe .

    if %errorlevel% neq 0 (
        echo   [ERROR] Build failed!
        pause
        exit /b 1
    )
)

echo.
echo   Starting NetStar...
echo   Browser will open automatically.
echo   Close this window or press Ctrl+C to stop.
echo.

cd /d "%~dp0"
netstar.exe
