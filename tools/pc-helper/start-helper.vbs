Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
d = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = d
sh.Run "cmd /c node """ & d & "\helper.js"" >> """ & d & "\helper-console.log"" 2>&1", 0, False
