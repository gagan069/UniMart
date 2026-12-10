@echo off
setlocal EnableExtensions EnableDelayedExpansion

REM Resolve repository root relative to this launcher
cd /d "%~dp0"
set "REPO_ROOT=%cd%"

echo ========================================================
echo  UNIMART Local Full-Stack Development Launcher (M2)
echo ========================================================

REM 1. Verify or locate JDK (prefers JAVA_HOME, skips Oracle javapath shim via lib\modules check)
if not defined JAVA_HOME (
  for /f "delims=" %%I in ('where javac 2^>nul') do (
    if exist "%%~dpI..\lib\modules" (
      for %%D in ("%%~dpI..") do set "JAVA_HOME=%%~fD"
      goto :jdk_checked
    )
  )
)
:jdk_checked
if not defined JAVA_HOME (
  echo [ERROR] JDK not found. Set JAVA_HOME or install JDK 21+.
  exit /b 1
)
where java >nul 2>&1 || (
  echo [ERROR] java executable not found on PATH.
  exit /b 1
)
echo [OK] Using JAVA_HOME=%JAVA_HOME%

REM 2. Verify Node & npm + installed frontend dependencies
where node >nul 2>&1 || (
  echo [ERROR] Node.js 20+ is required on PATH.
  exit /b 1
)
where npm >nul 2>&1 || (
  echo [ERROR] npm is required on PATH.
  exit /b 1
)
if not exist "%REPO_ROOT%\node_modules" (
  echo [ERROR] node_modules missing. Run "npm ci" once in "%REPO_ROOT%" before launching.
  exit /b 1
)

REM 3. Check backend configuration (non-fatal warning if DB credentials absent)
set "APP_HOST=127.0.0.1"
set "APP_PORT=8080"
if exist "%REPO_ROOT%\backend\.env" (
  for /f "usebackq tokens=1* delims==" %%A in ("%REPO_ROOT%\backend\.env") do (
    set "K=%%~A"
    if not "!K!"=="" if not "!K:~0,1!"=="#" (
      if /I "!K!"=="APP_HOST" set "APP_HOST=%%~B"
      if /I "!K!"=="APP_PORT" set "APP_PORT=%%~B"
    )
  )
) else (
  if not defined DB_PASSWORD (
    echo [WARN] backend\.env not found and DB_PASSWORD is unset.
    echo [WARN] Copy backend\.env.example to backend\.env and configure MySQL credentials so /api/ready connects cleanly.
  )
)

REM 4. Check if backend port is already occupied cleanly (do not kill unrelated processes)
powershell -NoProfile -Command "if (Get-NetTCPConnection -State Listen -LocalPort %APP_PORT% -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }" >nul 2>&1
if %errorlevel%==0 (
  echo [INFO] Port %APP_PORT% is already listening; skipping duplicate backend startup.
) else (
  echo [INFO] Building UniMart Java backend ^(skipping tests for quick startup^)...
  pushd "%REPO_ROOT%\backend"
  call mvnw.cmd -q -DskipTests package
  if errorlevel 1 (
    popd
    echo [ERROR] Backend Maven build failed.
    exit /b 1
  )
  start "UniMart Java Backend" /D "%REPO_ROOT%\backend" cmd /k "set JAVA_HOME=%JAVA_HOME%&& java -jar target\unimart-backend-0.1.0-SNAPSHOT.jar"
  popd

  echo [INFO] Waiting for backend health endpoint at http://%APP_HOST%:%APP_PORT%/api/health ...
  powershell -NoProfile -Command "$ok=$false; for($i=0;$i -lt 30;$i++){ try { $r=Invoke-RestMethod -Uri 'http://%APP_HOST%:%APP_PORT%/api/health' -TimeoutSec 2; if($r.status -eq 'ok'){ $ok=$true; break } } catch {}; Start-Sleep -Milliseconds 500 }; if(-not $ok){ exit 1 }" >nul 2>&1
  if errorlevel 1 (
    echo [ERROR] Backend did not respond on /api/health. Check the backend terminal window.
    exit /b 1
  )
  echo [OK] Backend liveness confirmed.
)

REM 5. Probe /api/ready honestly (reports DB availability without failing launcher)
powershell -NoProfile -Command "try { $r=Invoke-WebRequest -Uri 'http://%APP_HOST%:%APP_PORT%/api/ready' -UseBasicParsing -TimeoutSec 3; Write-Host ('[OK] Readiness HTTP ' + $r.StatusCode + ': ' + $r.Content) } catch { if($_.Exception.Response){ $sr=New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream()); Write-Host ('[WARN] Readiness unavailable (HTTP ' + [int]$_.Exception.Response.StatusCode + '): ' + $sr.ReadToEnd()) } else { Write-Host '[WARN] Readiness probe failed.' } }"

REM 6. Check Vite frontend port 5173
powershell -NoProfile -Command "if (Get-NetTCPConnection -State Listen -LocalPort 5173 -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }" >nul 2>&1
if %errorlevel%==0 (
  echo [INFO] Port 5173 is already listening; skipping duplicate Vite startup.
) else (
  start "UniMart Vite Frontend" /D "%REPO_ROOT%" cmd /k "npm run dev"
)

echo.
echo --------------------------------------------------------
echo  Frontend UI:      http://localhost:5173
echo  Proxied Health:   http://localhost:5173/api/health
echo  Backend Health:   http://%APP_HOST%:%APP_PORT%/api/health
echo  Backend Ready:    http://%APP_HOST%:%APP_PORT%/api/ready
echo --------------------------------------------------------
endlocal
