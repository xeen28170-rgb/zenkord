@echo off
setlocal
title Zenkord - Dev Rebuild and Inject
cd /d "%~dp0"
if errorlevel 1 goto :root_error

if not exist "package.json" goto :root_error
where pnpm >nul 2>&1
if not errorlevel 1 (
    set "PNPM=pnpm"
) else (
    where corepack >nul 2>&1
    if not errorlevel 1 (
        set "PNPM=corepack pnpm"
    ) else (
        where npm >nul 2>&1
        if errorlevel 1 goto :pnpm_error
        set "PNPM=npm exec --yes --package pnpm@11.11.0 -- pnpm"
    )
)

echo.
echo  Zenkord Dev Installer
echo  =====================
echo.
echo  [1/3] Closing Discord...
for %%P in (Discord DiscordPTB DiscordCanary DiscordDevelopment) do taskkill /F /T /IM %%P.exe >nul 2>&1

echo.
echo  [2/3] Building the development Discord bundle...
set "BUILD_DISCORD_ONLY=true"
call %PNPM% run build -- --dev
set "BUILD_EXIT=%ERRORLEVEL%"
set "BUILD_DISCORD_ONLY="
if not "%BUILD_EXIT%"=="0" goto :build_error
if not exist "dist\desktop\patcher.js" goto :bundle_error

echo.
echo  [3/3] Installing the development build...
call %PNPM% run inject
set "INJECT_EXIT=%ERRORLEVEL%"
if not "%INJECT_EXIT%"=="0" goto :inject_error

echo.
echo  Zenkord development build installed.
echo  The installer will launch Discord when injection finishes.
echo.
pause
exit /b 0

:root_error
echo [ERROR] Run this file from the Zenkord project folder.
goto :failed

:pnpm_error
echo [ERROR] pnpm, Corepack, and npm were not found. Install Node.js first.
goto :failed

:build_error
echo [ERROR] Development build failed with exit code %BUILD_EXIT%.
goto :failed

:bundle_error
echo [ERROR] Build finished without dist\desktop\patcher.js.
goto :failed

:inject_error
echo [ERROR] Injection failed with exit code %INJECT_EXIT%.
goto :failed

:failed
echo Attempting to reopen Discord...
call :start_discord
echo.
pause
exit /b 1

:start_discord
set "DISCORD_DIR=%LOCALAPPDATA%\Discord"
if exist "%DISCORD_DIR%\Update.exe" (
    start "" "%DISCORD_DIR%\Update.exe" --processStart Discord.exe
    exit /b 0
)
for /f "delims=" %%D in ('dir /b /ad /o-n "%DISCORD_DIR%\app-*" 2^>nul') do (
    if exist "%DISCORD_DIR%\%%D\Discord.exe" (
        start "" "%DISCORD_DIR%\%%D\Discord.exe"
        exit /b 0
    )
)
echo [WARN] Discord executable was not found. Open Discord manually.
exit /b 0
