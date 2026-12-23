:: Digterm: https://github.com/somore100/DigTerm
:: SPDX-FileCopyrightText: 2027 somore100
:: SPDX-License-Identifier: MIT

:: Windows: installs what is missing (with winget), then builds and runs Digterm from this folder.
::   setup-windows.bat          install, then run the app
::   setup-windows.bat test     install, then run the Rust tests
::   setup-windows.bat build    install, then make the installer
::   setup-windows.bat setup    install only
@echo off
setlocal
cd /d "%~dp0.."
set "MODE=%~1"
if "%MODE%"=="" set "MODE=run"
if not "%MODE%"=="run" if not "%MODE%"=="test" if not "%MODE%"=="build" if not "%MODE%"=="setup" goto usage

:: tools installed just now are not on this window's PATH yet
set "PATH=%PATH%;%ProgramFiles%\nodejs;%USERPROFILE%\.cargo\bin"

where node >nul 2>nul && goto have_node
call :get OpenJS.NodeJS.LTS || goto fail
:have_node

where rustup >nul 2>nul && goto have_rust
where cargo >nul 2>nul && goto have_rust
call :get Rustlang.Rustup || goto fail
:have_rust
cargo --version >nul 2>nul || rustup default stable || goto fail

call :find_cpp && goto have_cpp
echo Installing the Microsoft C++ Build Tools. This is a large download.
where winget >nul 2>nul || goto no_winget
winget install -e --id Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
call :find_cpp && goto have_cpp
echo The C++ tools are still not found. Open "Visual Studio Installer", choose Modify, and tick "Desktop development with C++".
goto fail
:have_cpp

echo Installing the project's libraries...
call npm ci || goto fail
if "%MODE%"=="setup" goto done
if "%MODE%"=="run" goto run
if "%MODE%"=="build" goto build
call npm run build || goto fail
cargo test --manifest-path src-tauri\Cargo.toml || goto fail
goto done

:run
call npm run tauri dev || goto fail
goto done

:build
call npm run tauri build -- --bundles nsis || goto fail
echo The installer is in src-tauri\target\release\bundle\nsis
goto done

:find_cpp
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" exit /b 1
"%VSWHERE%" -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath | findstr /r "." >nul
exit /b %errorlevel%

:get
where winget >nul 2>nul
if errorlevel 1 echo winget was not found. Install "App Installer" from the Microsoft Store, then run this again.
if errorlevel 1 exit /b 1
echo Installing %1 ...
winget install -e --id %1
exit /b %errorlevel%

:no_winget
echo winget was not found. Install "App Installer" from the Microsoft Store, then run this again.
goto fail

:usage
echo Use: setup-windows.bat [run^|test^|build^|setup]
exit /b 1

:fail
echo.
echo Something failed. The message above says what.
pause
exit /b 1

:done
echo Done.
pause
