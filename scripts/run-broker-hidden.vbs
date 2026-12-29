Option Explicit
Dim fso, shell, scriptDir, rootDir, nodeExe, brokerScript, logFile, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(scriptDir)
nodeExe = shell.ExpandEnvironmentStrings("%MOBILE_CUA_NODE%")
If nodeExe = "%MOBILE_CUA_NODE%" Or nodeExe = "" Then
  nodeExe = "node"
End If
brokerScript = rootDir & "\bin\broker.mjs"
logFile = rootDir & "\runtime\broker.log"
shell.CurrentDirectory = rootDir
cmd = "cmd.exe /c """"" & nodeExe & """ """ & brokerScript & """ >> """ & logFile & """ 2>&1"""
shell.Run cmd, 0, False
