@echo off
rem OpenZCode CLI launcher (Windows) - unified TS/Node single kernel
setlocal
set "DIR=%~dp0.."
set "BUNDLE="

if exist "%DIR%\packages\cli\dist\openzcode.cjs" (
  set "BUNDLE=%DIR%\packages\cli\dist\openzcode.cjs"
) else if exist "%DIR%\openzcode.cjs" (
  set "BUNDLE=%DIR%\openzcode.cjs"
)

if not defined BUNDLE goto missing

where node >nul 2>nul
if not errorlevel 1 (
  node "%BUNDLE%" %*
  exit /b
)

where electron >nul 2>nul
if not errorlevel 1 (
  set "ELECTRON_RUN_AS_NODE=1"
  electron "%BUNDLE%" %*
  exit /b
)

echo OpenZCode: neither node nor electron runtime found in PATH. 1>&2
exit /b 1

:missing
echo OpenZCode: CLI bundle (openzcode.cjs) not found. 1>&2
echo Build first: npm run build:cli 1>&2
exit /b 1
