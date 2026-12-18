Option Explicit

Dim shell, fso, projectRoot, nodePath, entryPath, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

projectRoot = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
nodePath = shell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
entryPath = fso.BuildPath(projectRoot, "bin\workbuddy-connect.mjs")

If Not fso.FileExists(nodePath) Then
  nodePath = "node.exe"
End If

shell.CurrentDirectory = projectRoot
command = """" & nodePath & """ """ & entryPath & """ serve"
shell.Run command, 0, False
