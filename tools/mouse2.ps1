$ErrorActionPreference = 'Continue'
# 资产根 = 脚本自身所在目录（vbs 以 powershell -File <uaDir>\mouse2.ps1 拉起本脚本）：
# 禁止写死机器路径——uaDir 可由 --set uaDir/root 派生到任意目录（1.1.0 修正：硬编码曾使
# 非默认 uaDir 的部署读不到 steps2.json、done 标记写不出去，本端恒超时 exit 4）
$ua  = $PSScriptRoot
$out = "$ua\out"
$log = New-Object System.Collections.Generic.List[string]
function L($m){ $log.Add((Get-Date -Format 'HH:mm:ss.fff') + ' ' + $m) }

Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class DpiH2 { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }'
[DpiH2]::SetProcessDPIAware() | Out-Null
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
try {
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class Inp2 {
  public delegate bool EnumProc(IntPtr h, IntPtr lp);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct IU { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public IU u; }
  [DllImport("user32.dll")] public static extern uint SendInput(uint n, INPUT[] a, int sz);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public static List<string> Wins = new List<string>();
  public static bool OnWin(IntPtr h, IntPtr lp){
    if(!IsWindowVisible(h)) return true;
    uint pid; GetWindowThreadProcessId(h, out pid);
    RECT r; GetWindowRect(h, out r);
    int area = (r.R - r.L) * (r.B - r.T);
    if(area < 10000) return true;
    StringBuilder sb = new StringBuilder(512); GetWindowText(h, sb, 512);
    Wins.Add(h.ToInt64() + "|" + pid + "|" + sb.ToString().Replace("|"," ") + "|" + r.L + "," + r.T + "," + r.R + "," + r.B);
    return true;
  }
  public static void Collect(){ Wins.Clear(); EnumWindows(OnWin, IntPtr.Zero); }
  public static bool Activate(IntPtr h){
    if(h == IntPtr.Zero) return false;
    if(IsIconic(h)) ShowWindow(h, 9);
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero);
    bool ok = SetForegroundWindow(h);
    if(!ok){ BringWindowToTop(h); ok = SetForegroundWindow(h); }
    return ok && GetForegroundWindow() == h;
  }
  public static INPUT MMove(int px, int py, int cx, int cy){
    INPUT i = new INPUT(); i.type = 0;
    i.u.mi.dx = (int)Math.Round(px * 65535.0 / (cx - 1));
    i.u.mi.dy = (int)Math.Round(py * 65535.0 / (cy - 1));
    i.u.mi.dwFlags = 0x8001; return i;
  }
  public static INPUT MBt(uint f){ INPUT i = new INPUT(); i.type = 0; i.u.mi.dwFlags = f; return i; }
  public static INPUT MWheel(int d){ INPUT i = new INPUT(); i.type = 0; i.u.mi.dwFlags = 0x800; i.u.mi.mouseData = unchecked((uint)d); return i; }
  public static INPUT KKey(ushort vk, uint f){ INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.dwFlags = f; return i; }
  public static void Send(INPUT[] a){ SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT))); }
  public static void MoveTo(int px, int py, int cx, int cy){ Send(new INPUT[]{ MMove(px, py, cx, cy) }); }
  public static void Click(int px, int py, int cx, int cy, bool right){
    Send(new INPUT[]{ MMove(px, py, cx, cy), MBt(right ? 0x8u : 0x2u), MBt(right ? 0x10u : 0x4u) });
  }
  public static void DblClick(int px, int py, int cx, int cy){
    Send(new INPUT[]{ MMove(px, py, cx, cy), MBt(0x2), MBt(0x4), MBt(0x2), MBt(0x4) });
  }
  public static void WheelSpin(int d){ Send(new INPUT[]{ MWheel(d) }); }
  public static void TapKey(ushort vk){ Send(new INPUT[]{ KKey(vk, 0), KKey(vk, 2) }); }
  public static INPUT KUni(ushort c, uint f){ INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = 0; i.u.ki.wScan = c; i.u.ki.dwFlags = f; return i; }
  public static void Uni(int c){ Send(new INPUT[]{ KUni((ushort)c, 4), KUni((ushort)c, 6) }); }
  public static void Combo(ushort mod, ushort k){
    Send(new INPUT[]{ KKey(mod, 0) }); System.Threading.Thread.Sleep(40);
    Send(new INPUT[]{ KKey(k, 0) }); System.Threading.Thread.Sleep(40);
    Send(new INPUT[]{ KKey(k, 2) }); System.Threading.Thread.Sleep(40);
    Send(new INPUT[]{ KKey(mod, 2) });
  }
  public static string Cur(){ POINT p; GetCursorPos(out p); return p.X + "," + p.Y; }
}
'@
} catch { L ("EXC-ADDCODE: " + $_.Exception.Message) }

function Save-Region($x, $y, $w, $h, $path){
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size($w, $h)))
  $g.Dispose()
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

function Save-Shot($path){
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  Save-Region 0 0 $b.Width $b.Height $path
  return "$($b.Width)x$($b.Height)"
}

function Find-Win($key){
  [Inp2]::Collect()
  $best = $null; $bestArea = -1
  foreach($line in [Inp2]::Wins){
    $p = $line -split '\|', 4
    if($p.Count -lt 4){ continue }
    $parts = $p[3] -split ','
    $area = ([int]$parts[2] - [int]$parts[0]) * ([int]$parts[3] - [int]$parts[1])
    $title = $p[2]
    $pname = ''
    try { $pname = (Get-Process -Id ([int]$p[1]) -ErrorAction Stop).Name } catch {}
    $match = ($pname -ieq $key) -or ($pname -ieq ($key -replace '\.exe$','')) -or ($title -like "*$key*")
    if($match -and $area -gt $bestArea){
      $bestArea = $area
      $best = @{ hwnd=[IntPtr][int64]$p[0]; pid=[int]$p[1]; pname=$pname; title=$title; rect=@{ L=[int]$parts[0]; T=[int]$parts[1]; R=[int]$parts[2]; B=[int]$parts[3] } }
    }
  }
  return $best
}

function Activate-Win($w){
  $ok = [Inp2]::Activate($w.hwnd)
  Start-Sleep -Milliseconds 600
  if(-not $ok){ Start-Sleep -Milliseconds 400; $ok = [Inp2]::Activate($w.hwnd) }
  return $ok
}

# appclick 族公共前段（1.1.0 收敛三段重复）：读最近一次 appshot 的窗口元数据 → 截图坐标
# 换算物理坐标 → 找窗。返回 @{ w; px; py; sx; sy }；meta 缺失返回 'meta'、窗口找不到返回
# 'win'——日志与 break 由调用方按各自动词落（-FAIL 行的动词前缀是本端 uaLogProblems 的
# 判据面，不在此处吞掉）
function Resolve-AppStep($s){
  $mfile = "$out\appshot_meta_" + ([regex]::Replace([string]$s.win,'\W','')) + ".json"
  if(-not (Test-Path $mfile)){ return 'meta' }
  $m = Get-Content -Raw -Encoding UTF8 $mfile | ConvertFrom-Json
  $w = Find-Win ([string]$s.win)
  if(-not $w){ return 'win' }
  $sx = $m.rect.w / [double]$m.imgw; $sy = $m.rect.h / [double]$m.imgh
  $px = [int]([math]::Round($m.rect.x + [double]$s.x * $sx))
  $py = [int]([math]::Round($m.rect.y + [double]$s.y * $sy))
  return @{ w=$w; px=$px; py=$py; sx=$sx; sy=$sy }
}

$cx = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width
$cy = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height
L ("screen=" + $cx + "x" + $cy + " cursor=" + [Inp2]::Cur())

$steps = Get-Content -Raw -Encoding UTF8 "$ua\steps2.json" | ConvertFrom-Json
foreach($s in $steps){
  try {
    switch($s.t){
      'move'   { [Inp2]::MoveTo([int]$s.x,[int]$s.y,$cx,$cy); L ("move " + $s.x + "," + $s.y) }
      'click'  { [Inp2]::Click([int]$s.x,[int]$s.y,$cx,$cy,$false); L ("click " + $s.x + "," + $s.y) }
      'rclick' { [Inp2]::Click([int]$s.x,[int]$s.y,$cx,$cy,$true);  L ("rclick " + $s.x + "," + $s.y) }
      'dbl'    { [Inp2]::DblClick([int]$s.x,[int]$s.y,$cx,$cy); L ("dbl " + $s.x + "," + $s.y) }
      'wheel'  { [Inp2]::WheelSpin([int]$s.d); L ("wheel " + $s.d) }
      'key'    { [Inp2]::TapKey([uint16]$s.vk); L ("key vk=" + $s.vk) }
      'wait'   { Start-Sleep -Milliseconds ([int]$s.ms); L ("wait " + $s.ms) }
      'cur'    { L ("cursor=" + [Inp2]::Cur()) }
      'shot'   { L ("shot " + $s.name + " " + (Save-Shot "$out\$($s.name).png")) }
      'uni'    { [Inp2]::Uni([int]$s.c); L ("uni " + $s.c) }
      'combo'  { [Inp2]::Combo([uint16]$s.m,[uint16]$s.k); L ("combo m=" + $s.m + " k=" + $s.k) }
      'appshot' {
        $w = Find-Win ([string]$s.win)
        if(-not $w){ L ("appshot-FAIL window-not-found: " + $s.win); break }
        $ok = Activate-Win $w
        $rw = $w.rect.R - $w.rect.L; $rh = $w.rect.B - $w.rect.T
        Save-Region $w.rect.L $w.rect.T $rw $rh "$out\$($s.name).png"
        $meta = @{ win=$s.win; name=$s.name; hwnd=$w.hwnd.ToInt64(); pid=$w.pid; pname=$w.pname; title=$w.title; rect=@{ x=$w.rect.L; y=$w.rect.T; w=$rw; h=$rh }; imgw=$rw; imgh=$rh; activated=$ok; time=(Get-Date -Format o) }
        $meta | ConvertTo-Json -Depth 4 | Set-Content -Encoding UTF8 ("$out\appshot_meta_" + ([regex]::Replace([string]$s.win,'\W','')) + ".json")
        L ("appshot " + $s.win + " hwnd=" + $w.hwnd.ToInt64() + " rect=(" + $w.rect.L + "," + $w.rect.T + ") " + $rw + "x" + $rh + " activated=" + $ok + " -> " + $s.name + ".png")
      }
      'appclick' {
        $r = Resolve-AppStep $s
        if($r -eq 'meta'){ L ("EXC no-appshot-meta for " + $s.win); break }
        if($r -eq 'win'){ L ("appclick-FAIL window-not-found: " + $s.win); break }
        $ok = Activate-Win $r.w
        [Inp2]::Click($r.px,$r.py,$cx,$cy,$false)
        L ("appclick win=" + $s.win + " shot(" + $s.x + "," + $s.y + ") scale(" + $r.sx + "," + $r.sy + ") -> phys(" + $r.px + "," + $r.py + ") activated=" + $ok)
      }
      'appdbl' {
        $r = Resolve-AppStep $s
        if($r -eq 'meta'){ L ("EXC no-appshot-meta for " + $s.win); break }
        if($r -eq 'win'){ L ("appdbl-FAIL window-not-found: " + $s.win); break }
        $ok = Activate-Win $r.w
        [Inp2]::DblClick($r.px,$r.py,$cx,$cy)
        L ("appdbl win=" + $s.win + " shot(" + $s.x + "," + $s.y + ") -> phys(" + $r.px + "," + $r.py + ") activated=" + $ok)
      }
      'aprclick' {
        $r = Resolve-AppStep $s
        if($r -eq 'meta'){ L ("EXC no-appshot-meta for " + $s.win); break }
        if($r -eq 'win'){ L ("aprclick-FAIL window-not-found: " + $s.win); break }
        $ok = Activate-Win $r.w
        [Inp2]::Click($r.px,$r.py,$cx,$cy,$true)
        L ("aprclick win=" + $s.win + " shot(" + $s.x + "," + $s.y + ") -> phys(" + $r.px + "," + $r.py + ") activated=" + $ok)
      }
      'appkey' {
        $w = Find-Win ([string]$s.win)
        if(-not $w){ L ("appkey-FAIL window-not-found: " + $s.win); break }
        $ok = Activate-Win $w
        [Inp2]::TapKey([uint16]$s.vk)
        L ("appkey win=" + $s.win + " vk=" + $s.vk + " activated=" + $ok)
      }
      default  { L ("unknown-step " + $s.t) }
    }
  } catch { L ("EXC step '" + $s.t + "': " + $_.Exception.Message) }
}
$log | Set-Content -Encoding UTF8 "$out\log2.txt"
'JOB-DONE' | Set-Content "$out\done2.txt"
