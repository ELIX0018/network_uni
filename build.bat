@echo off
chcp 65001 >nul 2>&1
title NetStar - Build

echo.
echo   ══════════════════════════════════════
echo         NetStar - Building...
echo   ══════════════════════════════════════
echo.

:: Check if Go is installed
where go >nul 2>&1
if %errorlevel% neq 0 (
    echo   [ERROR] Go is not installed or not in PATH.
    echo   Please install Go from https://go.dev/dl/
    echo.
    pause
    exit /b 1
)

echo   [1/3] Checking Go version...
go version
echo.

echo   [2/3] Tidying modules...
go mod tidy
echo.

echo   [3/3] Building netstar.exe...
set CGO_ENABLED=0
set GOOS=windows
set GOARCH=amd64
go build -ldflags="-s -w -H windowsgui" -o netstar.exe .

if %errorlevel% neq 0 (
    echo.
    echo   [ERROR] Build failed!
    pause
    exit /b 1
)

echo.
echo   ══════════════════════════════════════
echo         Build successful!
echo         Output: netstar.exe
echo   ══════════════════════════════════════
echo.
echo   Run "run.bat" to start NetStar.
echo.
pause
