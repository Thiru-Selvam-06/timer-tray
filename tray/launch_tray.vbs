Set fso = CreateObject("Scripting.FileSystemObject")
Set WshShell = CreateObject("WScript.Shell")
Set procEnv = WshShell.Environment("PROCESS")
On Error Resume Next
procEnv.Remove "ELECTRON_RUN_AS_NODE"
On Error GoTo 0
trayDir = fso.GetParentFolderName(WScript.ScriptFullName)
WshShell.CurrentDirectory = trayDir
electronExe = trayDir & "\node_modules\electron\dist\electron.exe"
WshShell.Run """" & electronExe & """ .", 0, False
