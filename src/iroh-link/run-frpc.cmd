@echo off
rem frpc-host.ps1 task wrapper: stdout/stderr to log, for troubleshooting.
rem Run as the account that owns the DSH profile (see docs/iroh-link.md).
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0frpc-host.ps1" -Root "%~dp0." -CredFile "%USERPROFILE%\.dsh\.credentials.yaml" >> "%~dp0frpc-task.out.log" 2>&1
