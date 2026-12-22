# The person's window: a text box that must stay empty. What reaches it is written to the file given.
param([string]$File)
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object Windows.Forms.Form -Property @{ Text = "Person"; Width = 420; Height = 160; StartPosition = "Manual"; Left = 500; Top = 380 }
$box = New-Object Windows.Forms.TextBox -Property @{ Dock = "Fill"; Multiline = $true }
$box.Add_TextChanged({ [IO.File]::WriteAllText($File, $box.Text) })
$form.Controls.Add($box)
$form.Add_Shown({ [IO.File]::WriteAllText($File, ""); $form.Activate(); $box.Focus() })
[Windows.Forms.Application]::Run($form)
