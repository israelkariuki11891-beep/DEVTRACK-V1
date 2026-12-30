$ProjectDir = $PSScriptRoot
$PythonW = Join-Path $ProjectDir "venv\Scripts\pythonw.exe"
$ShortcutPath = Join-Path ([Environment]::GetFolderPath("Desktop")) "DevTrack Studio.lnk"

if (-not (Test-Path $PythonW)) {
    Write-Error "Virtual environment not found at $PythonW. Create it first."
    exit 1
}

$WshShell = New-Object -ComObject WScript.Shell
$Shortcut = $WshShell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath = $PythonW
$Shortcut.Arguments = "desktop.py"
$Shortcut.WorkingDirectory = $ProjectDir
$Shortcut.Description = "Launch DevTrack Studio"
$Shortcut.Save()

Write-Host "Shortcut created at: $ShortcutPath"