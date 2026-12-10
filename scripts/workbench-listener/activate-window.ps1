if(!('WbPointer' -as [type])){Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;using System.Drawing;using System.Runtime.InteropServices;
public static class WbPointer {
 [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point p);
 [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h,uint flags);
 [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h,IntPtr z,int x,int y,int w,int ht,uint flags);
 [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h,int idx);
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point pt);
 [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
 [DllImport("user32.dll")] public static extern void mouse_event(uint f,uint x,uint y,uint d,UIntPtr ex);
 public static bool Click(IntPtr expected,Point pt){if(GetAncestor(WindowFromPoint(pt),2)!=expected)return false;foreach(var key in new[]{1,2,16,17,18,91,92})if(GetAsyncKeyState(key)<0)return false;Point before;if(!GetCursorPos(out before)||!SetCursorPos(pt.X,pt.Y))return false;try{Point actual;if(!GetCursorPos(out actual)||actual!=pt||GetAncestor(WindowFromPoint(pt),2)!=expected)return false;mouse_event(2,0,0,0,UIntPtr.Zero);mouse_event(4,0,0,0,UIntPtr.Zero);return true;}finally{Point after;if(GetCursorPos(out after)&&after==pt)SetCursorPos(before.X,before.Y);}}
}
'@}
function Wb-NewTask($p){
 $h=$p.MainWindowHandle; $original=([WbPointer]::GetWindowLong($h,-20) -band 8) -ne 0
 try{if(![WbPointer]::SetWindowPos($h,[intptr](-1),0,0,0,0,19)){return $false}; $v=Wb-Ocr $p
 $ls=@($v.lines | Where-Object {($_.Text -replace '\s','') -match '^[^\p{L}\p{N}]{0,3}新建任务$'}); if($ls.Count -ne 1){return $false}
 $ww=@($ls[0].Words|ForEach-Object {$_});$r=$ww[-1].BoundingRect; if($r.X -gt $v.width*0.25 -or $r.Y -gt $v.height*0.45){return $false}
 $pt=New-Object Drawing.Point(($v.rect.Left+[int]($r.X+$r.Width/2)),($v.rect.Top+[int]($r.Y+$r.Height/2))); if(![WbPointer]::Click($h,$pt)){return $false}; $until=[datetime]::UtcNow.AddSeconds(2); while([WbVisible]::GetForegroundWindow() -ne $h -and [datetime]::UtcNow -lt $until){Start-Sleep -Milliseconds 100}; return ([WbVisible]::GetForegroundWindow() -eq $h)
 }finally{if(!$original){[void][WbPointer]::SetWindowPos($h,[intptr](-2),0,0,0,0,19)}}
}
