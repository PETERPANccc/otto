$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing,System.Runtime.WindowsRuntime,UIAutomationClient,UIAutomationTypes
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class WbVisible {
 [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left,Top,Right,Bottom; }
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out Rect r);
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);
 [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int command);
}
'@
$null=[WbVisible]::SetThreadDpiAwarenessContext([intptr](-4))
$null=[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null=[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$null=[Windows.Storage.Streams.IRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]
$asTask=[System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
function Wb-Await($operation,$type){$task=$asTask.MakeGenericMethod($type).Invoke($null,@($operation)); if(!$task.Wait(10000)){throw 'OCR timed out'}; $task.Result}
function Wb-Window { $ps=@(Get-Process -Name WorkBuddy,WorkBuddy-app -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ceq 'WorkBuddy' }); if($ps.Count -ne 1){throw 'No unique WorkBuddy window'}; $ps[0] }
function Wb-Ocr($proc){
 $proc.Refresh(); $h=$proc.MainWindowHandle; if([WbVisible]::IsIconic($h)){throw 'Window minimized'}; $r=New-Object WbVisible+Rect; if(![WbVisible]::GetWindowRect($h,[ref]$r)){throw 'Window bounds unavailable'}
 $width=$r.Right-$r.Left; $height=$r.Bottom-$r.Top; if($width -lt 300 -or $height -lt 200 -or $width -gt 6000 -or $height -gt 4000){throw 'Unexpected window bounds'}
 $bmp=New-Object Drawing.Bitmap($width,$height); $g=[Drawing.Graphics]::FromImage($bmp); $dc=$g.GetHdc(); try{$ok=[WbVisible]::PrintWindow($h,$dc,2)}finally{$g.ReleaseHdc($dc);$g.Dispose()}; if(!$ok){$bmp.Dispose();throw 'Cannot capture target window'}
 $colors=@{}; for($y=17;$y -lt $height;$y+=37){for($x=17;$x -lt $width;$x+=37){$colors[$bmp.GetPixel($x,$y).ToArgb()]=$true}}
 $s=New-Object IO.MemoryStream; try{$bmp.Save($s,[Drawing.Imaging.ImageFormat]::Png)}finally{$bmp.Dispose()}; $s.Position=0; $rs=[System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($s)
 try{$decoder=Wb-Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($rs)) ([Windows.Graphics.Imaging.BitmapDecoder]); $sb=Wb-Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap]); try{$engine=[Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages(); if(!$engine){throw 'Local OCR unavailable'}; $result=Wb-Await ($engine.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult]); [pscustomobject]@{rect=$r;width=$width;height=$height;colors=$colors.Count;chars=$result.Text.Length;rtype=if($null -ne $result){$result.GetType().FullName};lines=$result.Lines;language=$engine.RecognizerLanguage.LanguageTag}}finally{$sb.Dispose()}}finally{$rs.Dispose();$s.Dispose()}
}
if($MyInvocation.InvocationName -ne '.'){
 $p=Wb-Window; $view=Wb-Ocr $p; 'Target-only OCR: '+$view.width+'x'+$view.height+'; lines='+$view.lines.Count+'; language='+$view.language; foreach($line in $view.lines){$s=$line.Text -replace '\s',''; if($s -match '^(新建任务|发起任务|新任务|新建对话|创建任务|开始新任务|登录|立即登录|扫码登录|登录WorkBuddy|注册|手机号登录|微信登录|WorkBuddy|发送|自动化|首页|新建|Newtask|Newchat|Signin|回到首页|跳过|工作台|历史任务|添加任务|助理|技能|今天有什么|今天想做什么)(?:Ctrl\+N)?$'){"label=$s; first-word-bounds="+($line.Words[0].BoundingRect | ConvertTo-Json -Compress)}}
}
