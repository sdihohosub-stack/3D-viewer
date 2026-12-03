Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
d = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = d
q = Chr(34)
nodeExe = "node"
If fso.FileExists(d & "\node\node.exe") Then nodeExe = q & d & "\node\node.exe" & q
inner = nodeExe & " " & q & d & "\helper.js" & q & " >> " & q & d & "\helper-console.log" & q & " 2>&1"
sh.Run "cmd /c " & q & inner & q, 0, False
