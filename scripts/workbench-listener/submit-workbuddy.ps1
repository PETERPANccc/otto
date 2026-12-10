$ErrorActionPreference = 'Stop'
try {
  [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
  $inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
  if ($inputData.marker -notmatch '^WBT[0-9a-f]{20}$' -or $inputData.message.Length -gt 14000 -or !$inputData.message.StartsWith("本机工作台任务 $($inputData.marker)")) { throw 'invalid task' }
  Add-Type -TypeDefinition @'
using System;using System.Runtime.InteropServices;using System.Collections.Generic;
public static class WbSubmitKeys {
 [StructLayout(LayoutKind.Sequential)] struct Key {public ushort vk,scan;public uint flags,time;public UIntPtr extra;}
 [StructLayout(LayoutKind.Sequential)] struct Mouse {public int x,y;public uint data,flags,time;public UIntPtr extra;}
 [StructLayout(LayoutKind.Explicit)] struct Fields {[FieldOffset(0)]public Key k;[FieldOffset(0)]public Mouse m;}
 [StructLayout(LayoutKind.Sequential)] struct Input {public uint type;public Fields fields;}
 [DllImport("user32.dll")] static extern uint SendInput(uint count,Input[] ev,int size);
 [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
 public static bool Send(IntPtr h,string text,bool enter){if(GetForegroundWindow()!=h)return false;foreach(var k in new[]{1,2,16,17,18,91,92})if(GetAsyncKeyState(k)<0)return false;var ev=new List<Input>();foreach(char c in enter?"\r":text){for(int i=0;i<2;i++){var t=new Input();t.type=1;t.fields.k.vk=(ushort)(enter?13:0);t.fields.k.scan=(ushort)(enter?0:c);t.fields.k.flags=(uint)((enter?0:4)+2*i);ev.Add(t);}}return GetForegroundWindow()==h && SendInput((uint)ev.Count,ev.ToArray(),Marshal.SizeOf(typeof(Input)))==ev.Count;}
}
'@
  $p = Wb-Window; $h = $p.MainWindowHandle
  $sig = Get-AuthenticodeSignature $p.Path
  $knownBuild = ($p.FileVersion -eq '5.11.3' -and (Split-Path -Leaf $p.Path) -eq 'WorkBuddy.exe') -or ($p.FileVersion -eq '5.12.3' -and (Split-Path -Leaf $p.Path) -eq 'WorkBuddy-app.exe')
  if ($sig.Status -ne 'Valid' -or !$knownBuild -or $sig.SignerCertificate.Subject -notmatch 'Tencent|腾讯') { throw 'unverified application' }
  if ([WbVisible]::IsIconic($h)) { [void][WbVisible]::ShowWindow($h,9); Start-Sleep -Milliseconds 300 }
  function Lines($v) { foreach ($l in $v.lines) { $words = @($l.Words | ForEach-Object { $_ }); if (!$words.Count) { continue }; $r = $words[0].BoundingRect; if ($r.X -ge $v.width*0.29 -and $r.Y -gt $v.height*0.10) { [pscustomobject]@{ x=$r.X; y=$r.Y; t=($l.Text -replace '\s',''); r=$r } } } }
  function Hints($lines) { @($lines | Where-Object { $_.t -match '^今天帮你做些什么[?？][@＠]添加上下文[,，][/／]调用技能与指令$' }) }
  $before = Wb-Ocr $p
  if (@($before.lines | Where-Object { ($_.Text -replace '\s','') -match '^(停止生成|停止任务|中止任务|Stopgenerating)$' }).Count) { throw 'app busy' }
  if (!(Wb-NewTask $p)) { throw 'new task unavailable' }
  $until = [datetime]::UtcNow.AddSeconds(7)
  do { $v = Wb-Ocr $p; $lines = @(Lines $v); $hint = @(Hints $lines); if ($hint.Count -eq 1) { break }; Start-Sleep -Milliseconds 150 } while ([datetime]::UtcNow -lt $until)
  if ($hint.Count -ne 1 -or [WbVisible]::GetForegroundWindow() -ne $h) { throw 'composer unavailable' }
  $r = $hint[0].r
  $point = New-Object Drawing.Point(($v.rect.Left+[int]($r.X+$r.Width/2)),($v.rect.Top+[int]($r.Y+$r.Height/2)))
  if (![WbPointer]::Click($h,$point) -or ![WbSubmitKeys]::Send($h,$inputData.message,$false)) { throw 'draft unavailable' }
  $until = [datetime]::UtcNow.AddSeconds(7)
  do { $v=Wb-Ocr $p; $lines=@(Lines $v); $draft=($lines | Sort-Object y,x | ForEach-Object {$_.t}) -join ''; if ($draft.ToLowerInvariant().Contains($inputData.marker.ToLowerInvariant()) -and @(Hints $lines).Count -eq 0) { break }; Start-Sleep -Milliseconds 150 } while ([datetime]::UtcNow -lt $until)
  if (!$draft.ToLowerInvariant().Contains($inputData.marker.ToLowerInvariant()) -or @(Hints $lines).Count -ne 0 -or ![WbSubmitKeys]::Send($h,'',$true)) { throw 'submission refused' }
  [Console]::WriteLine('submitted')
} catch { [Console]::Error.WriteLine('原 WorkBuddy 未确认提交；未自动重试。'); exit 1 }
