# Digterm: https://github.com/somore100/DigTerm
# SPDX-FileCopyrightText: 2027 somore100
# SPDX-License-Identifier: MIT

# Digterm shell integration (PowerShell): marks prompt/command/output boundaries with OSC 133.
# Every marker carries a secret that only this shell knows, so output from programs cannot fake a command boundary.
# Sent to PowerShell as -EncodedCommand, so no script file is run and the execution policy does not matter.
# Written without being tried on Windows: if something here fails, the shell must still start (hence the try blocks).
$global:__dt_tok = $env:DIGTERM_MARK
Remove-Item Env:DIGTERM_MARK -ErrorAction SilentlyContinue
$global:__dt_first = $true
$global:__dt_real = $function:prompt
try {
  function global:prompt {
    $ok = $?
    $ec = 0
    if (-not $ok) { $ec = 1; if ($global:LASTEXITCODE) { $ec = $global:LASTEXITCODE } }
    $e = [char]27; $b = [char]7
    $t = $global:__dt_tok
    $out = ''
    if (-not $global:__dt_first) { $out += "$e]133;D;$ec;$t$b" }
    $global:__dt_first = $false
    $out += "$e]133;A;$t$b"
    $p = if ($global:__dt_real) { & $global:__dt_real } else { "PS $($executionContext.SessionState.Path.CurrentLocation)> " }
    return $out + $p + "$e]133;B;$t$b"
  }
} catch {}
# The command as typed (133;E), then the start of its output (133;C), when Enter is pressed.
try {
  if (Get-Command Set-PSReadLineKeyHandler -ErrorAction SilentlyContinue) {
    Set-PSReadLineKeyHandler -Key Enter -ScriptBlock {
      $line = $null; $cur = $null
      [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$line, [ref]$cur)
      if ($line -and $line.Trim()) {
        $e = [char]27; $b = [char]7
        $c = $line
        if ($c.Length -gt 2000) { $c = $c.Substring(0, 2000) }
        # Sent as plain ASCII (%XX of the UTF-8 bytes): the console's code page would turn letters such as S-caron into S.
        $sb = New-Object System.Text.StringBuilder
        foreach ($by in [System.Text.Encoding]::UTF8.GetBytes($c)) {
          if ($by -eq 13) { continue }
          if ($by -lt 32 -or $by -ge 127 -or $by -eq 37 -or $by -eq 59) { [void]$sb.AppendFormat('%{0:X2}', $by) }
          else { [void]$sb.Append([char]$by) }
          if ($sb.Length -ge 7800) { break }
        }
        # "nl": PowerShell prints the newline after Enter only later, so it is not part of the output.
        [Console]::Out.Write("$e]133;E;$($sb.ToString());$($global:__dt_tok)$b$e]133;C;$($global:__dt_tok);nl$b")
      }
      [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
    }
  }
} catch {}
# Digterm "folder" command: lists the folder.
function global:folder { Get-ChildItem @args }
