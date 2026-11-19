// 远程屏幕标注域（0.17.0）：覆盖窗 python 脚本构建、标记消毒、X 会话环境发现与失败分类。
// 用途：agent 先用 screenshot 识图，再调 annotate 在用户正看着的物理屏幕上画红框+编号圆片指认，
// 消除文字描述误差。设计要点（真机实证：Ubuntu GNOME 50.1 Wayland，GTK3 经 XWayland 定位小窗，
// 非全屏）：窗口真透明（rgba visual，depth 32）+ 点击穿透（空 input shape region）+ 定时自灭
// （GLib.timeout_add_seconds）；窗口用 Gtk.WindowType.POPUP（override-redirect，绕过 WM）——
// WM 管理窗口会被 mutter 强制工作区约束（贴边标注实测整体偏移 ~33px，面板区域永远盖不住），
// OR 窗按请求坐标原样摆放且永不聚焦；窗口几何仍自钳制屏内（防止无意义的超大越界窗），
// 再用偏移 (ox, oy) 平移画布原点，标记的屏幕绝对坐标不变。
// 运行环境 GDK_BACKEND=x11 + 发现级联拿到的 DISPLAY/XAUTHORITY。
// 本模块只做纯构建/消毒/解析；ssh 执行、setsid 后台启动、回执组装由 mcp-server 完成
// （与 screenshot.mjs 同构：常量导出 + 纯函数 + 失败分类，依赖边：仅 node 内置）。

// 数值单源：tool-defs 描述文本中的数值经这些常量插值（DEVELOPMENT §11"文本×常量"约定）；
// ANNOTATE_MARGIN_PX 只被覆盖窗脚本构建器消费、不出现在工具描述文案中
export const ANNOTATE_DEFAULT_DURATION_MS = 10000;
export const ANNOTATE_MIN_DURATION_MS = 1000;
export const ANNOTATE_MAX_DURATION_MS = 60000;
// 标记包围盒外扩边距（px）：给编号圆片与 label 文字留出画布空间
export const ANNOTATE_MARGIN_PX = 40;
export const ANNOTATE_MAX_MARKS = 8;
// label 长度上限（trim 后计）：label 会显示在红框上方，过长会溢出画布
export const ANNOTATE_MAX_LABEL_CHARS = 40;
// 短窗存活确认（false success 堵口，E4 轮 2）：setsid 后台启动后 launch 命令不再"立即返回"，
// 而是内联 sleep 短窗等 SHOWN 事件落地，再 tail 诊断日志尾部经哨兵标记回传——同一条命令、
// 同一次 ssh 连接完成（无第二次连接），launch 10s 超时上限内可容纳（净增耗时 ~1.6s）
export const ANNOTATE_ALIVE_WAIT_SECONDS = 1.5;
export const ANNOTATE_ALIVE_TAIL_LINES = 40;
// 失败文案附带的日志关键行摘录上限（防长 traceback 刷屏；保尾——最近行最接近崩溃点）
export const ANNOTATE_ALIVE_EXCERPT_LINES = 10;

// 失败退出码族（预检脚本与覆盖窗脚本两端同源；60/61 已被 screenshot 域占用同号不同义，
// 各 ssh 调用独立解析互不冲突，本域 no-session 与 screenshot 的 no-session 语义一致文案呼应）
const EXIT_NO_SESSION = 61;   // 预检：无活动图形会话（发现级联全部落空）
const EXIT_MISSING_DEPS = 62; // 预检：python3-gi / python3-gi-cairo 依赖缺失（stderr 带 dep 分级标记）
const EXIT_NO_RGBA = 63;      // 覆盖窗：合成器不提供 rgba visual（不支持合成）

// durationMs 归一化单源（E3 统一口径；mcp-server 成功回执与本模块覆盖窗脚本构建器同源消费）：
// 非有限数（NaN/±Infinity/非数值型）无法钳制 → 回默认；有限数越界（0/负值与正值越界同口径对称）
// → 钳进 [MIN, MAX]。任一调整都随返回值带注明（回执括注展示），绝不静默改写用户入参。
export function annotateDuration(rawMs) {
  const raw = Number(rawMs ?? ANNOTATE_DEFAULT_DURATION_MS);
  if (!Number.isFinite(raw)) {
    return {
      ms: ANNOTATE_DEFAULT_DURATION_MS,
      note: `durationMs 非有效数字，已回默认 ${ANNOTATE_DEFAULT_DURATION_MS}ms`,
    };
  }
  const ms = Math.min(Math.max(raw, ANNOTATE_MIN_DURATION_MS), ANNOTATE_MAX_DURATION_MS);
  return {
    ms,
    note: ms !== raw ? `durationMs 越界（含 0/负值）已钳制到 ${ANNOTATE_MIN_DURATION_MS}-${ANNOTATE_MAX_DURATION_MS} 区间` : "",
  };
}

// 依赖探测的 python 代码（gi→cairo→Region 外来类型→屏幕尺寸一次拿全；不含单引号，外层 sh 单引号包裹）
const PY_PROBE =
  'import gi; gi.require_version("Gtk", "3.0"); from gi.repository import Gtk, Gdk; import cairo; ' +
  'cairo.Region(); s = Gdk.Screen.get_default(); ' +
  'print("RS_ANNOTATE_SCREEN=%dx%d" % (s.get_width(), s.get_height()))';

// DISPLAY/XAUTHORITY 白名单消毒：两者会被单引号包裹拼进远端启动命令，剔除引号/空白/分号等
// 防注入（ARCHITECTURE §6：拼进远程 shell 的动态文本必须消毒）。与 screenshot.mjs sanitizeDisplay
// 同思路但字符集不同（X 路径含 / 与 @），不共用。
function sanitizeAnnotateDisplay(display) {
  return String(display ?? "").replace(/[^A-Za-z0-9_:@.-]/g, "").slice(0, 64);
}

function sanitizeAuthPath(p) {
  return String(p ?? "").replace(/[^A-Za-z0-9/_.:@-]/g, "").slice(0, 256);
}

// 标记消毒与归一化（纯函数）：x/y/w/h 必须是有限数字并四舍五入取整（w/h>0），
// label trim 后剔除控制字符并限长——控制字符剔除保证"单行字面量"前提（换行会破坏 python 源码
// 行结构），后续嵌入由 annotateOverlayScript 用 JSON 字面量编码完成（JSON 转义是 python 双引号
// 字面量转义的子集，含引号/反斜杠的 label 不可能逃出字面量注入代码，单测钉住）。
// 坐标是否超屏幕边界不在此处钳——屏幕尺寸只有远端知道，交给覆盖窗脚本自钳制并在回执说明。
export function sanitizeMarks(marks) {
  if (!Array.isArray(marks) || marks.length === 0) {
    throw new Error("缺少 marks（标注数组）：至少提供一个 {x, y, w, h} 标记，坐标来自你看到的截图图片像素");
  }
  if (marks.length > ANNOTATE_MAX_MARKS) {
    throw new Error(`marks 数量 ${marks.length} 超过上限 ${ANNOTATE_MAX_MARKS}：请合并相邻区域或分两次标注`);
  }
  return marks.map((m, i) => {
    const at = `marks[${i}]`;
    if (typeof m !== "object" || m === null) {
      throw new Error(`${at} 必须是对象 {x, y, w, h, label?}`);
    }
    const out = {};
    for (const k of ["x", "y", "w", "h"]) {
      const v = m[k];
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw new Error(`${at}.${k} 必须是有限数字（收到 ${typeof v === "number" ? v : typeof v}）`);
      }
      out[k] = Math.round(v);
    }
    if (out.w <= 0 || out.h <= 0) {
      throw new Error(`${at} 的 w/h 必须大于 0（收到 ${m.w}x${m.h}）：红框需要正的宽高`);
    }
    let label = "";
    if (m.label !== undefined && m.label !== null) {
      if (typeof m.label !== "string") {
        throw new Error(`${at}.label 必须是字符串`);
      }
      label = m.label.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, ANNOTATE_MAX_LABEL_CHARS);
    }
    return { ...out, label };
  });
}

// 覆盖窗 python 脚本（纯函数，可单测）。要点：
// ① imgWidth/imgHeight 可选（模型看到的截图尺寸）——脚本内取屏幕宽高（X11 后端=物理像素），有 img
//    尺寸则等比换算 sx=screenW/imgWidth 并把标记坐标乘 sx/sy；无则按物理像素解释。屏幕尺寸经
//    Gdk.Display monitor 几何并集取得而非 Gdk.Screen.get_width/height——后者已废弃，每次调用向诊断
//    日志吐 DeprecationWarning 污染排查（E4，真机单 monitor 实测 1920x1200 数值不变）；且 API 形态
//    必须是 get_monitor(i).get_geometry()——get_monitor_geometry 在真机 PyGObject/GTK3 3.56.2 绑定
//    缺席（AttributeError 必崩、窗口从不显示，E4 轮 2 真机实测）；rgba visual 仍取自 Gdk.Screen
//    （get_rgba_visual 驱动 exit 63 失败分类，按最小改动原则不迁移）；
// ② 多标记一次画完：包围盒取所有标记并集再外扩 MARGIN，一个窗口装下全部标记；
// ③ 每个标记：红框（线宽 5）+ 左上角红底白字编号圆片（圆心在标记左上角，1-based）+ 可选 label
//    文字显示在框上方居左（红底白字，保证任何背景下可读）；
// ④ DURATION_S 秒后 GLib 超时自灭（durationMs 经 annotateDuration 统一口径归一化后换算秒）；
// ⑤ stderr 事件流 BACKEND/RGBA-VISUAL/SCREEN/SCALE/XID/SHOWN/SHAPE-FAIL/CLOSE，供真机诊断；
// ⑥ 窗口几何自钳制 ≥0 并平移画布（见模块头注释）。
export function annotateOverlayScript({ marks, durationMs = ANNOTATE_DEFAULT_DURATION_MS, imgWidth = 0, imgHeight = 0 } = {}) {
  const num = (v) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? n : 0;
  };
  const seconds = Math.max(1, Math.round(annotateDuration(durationMs).ms / 1000));
  const iw = Math.max(0, num(imgWidth));
  const ih = Math.max(0, num(imgHeight));
  const list = (Array.isArray(marks) ? marks : []).slice(0, ANNOTATE_MAX_MARKS);
  const markArgs = list
    .map((m) => "(" + num(m?.x) + ", " + num(m?.y) + ", " + num(m?.w) + ", " + num(m?.h) + ", " + JSON.stringify(String(m?.label ?? "")) + ")")
    .join(", ");
  return [
    "import os",
    "import sys",
    "import math",
    "import gi",
    'gi.require_version("Gtk", "3.0")',
    "from gi.repository import Gtk, GLib, Gdk",
    "import cairo",
    "",
    "MARGIN = " + ANNOTATE_MARGIN_PX,
    "DURATION_S = " + seconds,
    "IMG_W = " + iw,
    "IMG_H = " + ih,
    "MARKS = [" + markArgs + "]",
    "",
    "def log(m):",
    "    print(m, file=sys.stderr, flush=True)",
    "",
    'log("BACKEND:" + os.environ.get("GDK_BACKEND", ""))',
    "screen = Gdk.Screen.get_default()",
    "visual = screen.get_rgba_visual()",
    "if visual is None:",
    '    log("RGBA-VISUAL:missing")',
    "    sys.exit(" + EXIT_NO_RGBA + ")",
    'log("RGBA-VISUAL:ok")',
    "# E4: Screen.get_width/height 已废弃（DeprecationWarning 污染诊断日志）→ Display monitor 几何并集。",
    "# 形态必须是 get_monitor(i).get_geometry()：get_monitor_geometry 在真机 PyGObject/GTK3 绑定缺席",
    "# （AttributeError: 'X11Display' object has no attribute 'get_monitor_geometry'）→ 覆盖窗必崩",
    "disp = Gdk.Display.get_default()",
    "sw = 1",
    "sh = 1",
    "for _i in range(disp.get_n_monitors()):",
    "    _g = disp.get_monitor(_i).get_geometry()",
    "    sw = max(sw, _g.x + _g.width)",
    "    sh = max(sh, _g.y + _g.height)",
    "sx = (float(sw) / IMG_W) if IMG_W > 0 else 1.0",
    "sy = (float(sh) / IMG_H) if IMG_H > 0 else 1.0",
    'log("SCREEN:%dx%d" % (sw, sh))',
    'log("SCALE:%.4f,%.4f" % (sx, sy))',
    "pts = [(x * sx, y * sy, w * sx, h * sy, lab) for (x, y, w, h, lab) in MARKS]",
    "uminx = int(min(p[0] for p in pts)) - MARGIN",
    "uminy = int(min(p[1] for p in pts)) - MARGIN",
    "umaxx = int(max(p[0] + p[2] for p in pts)) + MARGIN",
    "umaxy = int(max(p[1] + p[3] for p in pts)) + MARGIN",
    "# mutter 对 WM 管理窗口强制工作区约束（E5：贴边标注被钳离真实位置 ~33px）——已在窗口层用",
    "# POPUP(override-redirect) 根治；此处仍把窗口矩形钳到屏内，避免越界超大多余窗面",
    "minx = max(0, uminx)",
    "miny = max(0, uminy)",
    "maxx = min(sw, umaxx)",
    "maxy = min(sh, umaxy)",
    "W = max(1, maxx - minx)",
    "H = max(1, maxy - miny)",
    "ox = minx - uminx",
    "oy = miny - uminy",
    "# E5（用户实测发现）：WM 管理的 X11 窗口被 mutter 强制工作区约束——type_hint NOTIFICATION",
    "# 也会被钳到顶栏下缘（贴顶标注实测整体偏移 ~33px，永远盖不住面板内的时钟）。改用",
    "# Gtk.WindowType.POPUP = override-redirect 窗：绕过 WM，按请求坐标原样摆放、永不聚焦、",
    "# 不进任务栏，keep_above/accept_focus 等 WM 提示全部不再需要",
    "win = Gtk.Window(type=Gtk.WindowType.POPUP)",
    "win.set_app_paintable(True)",
    "win.set_visual(visual)",
    "win.move(minx, miny)",
    "win.resize(W, H)",
    "PANEL_RED = (0.95, 0.10, 0.10)",
    "",
    "def on_draw(_w, cr):",
    "    cr.set_source_rgba(0.0, 0.0, 0.0, 0.0)",
    "    cr.set_operator(cairo.OPERATOR_SOURCE)",
    "    cr.paint()",
    "    cr.set_operator(cairo.OPERATOR_OVER)",
    "    for i, (x, y, w, h, lab) in enumerate(pts):",
    "        px = x - uminx - ox",
    "        py = y - uminy - oy",
    "        cr.set_source_rgba(PANEL_RED[0], PANEL_RED[1], PANEL_RED[2], 0.95)",
    "        cr.set_line_width(5.0)",
    "        cr.rectangle(px, py, w, h)",
    "        cr.stroke()",
    "        cr.arc(px, py, 14.0, 0.0, 2 * math.pi)",
    "        cr.fill()",
    "        t = str(i + 1)",
    "        cr.set_source_rgba(1.0, 1.0, 1.0, 1.0)",
    '        cr.select_font_face("sans", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)',
    "        cr.set_font_size(16.0)",
    "        e = cr.text_extents(t)",
    "        cr.move_to(px - e.width / 2.0 - e.x_bearing, py - e.height / 2.0 - e.y_bearing)",
    "        cr.show_text(t)",
    "        if lab:",
    "            cr.set_font_size(13.0)",
    "            e = cr.text_extents(lab)",
    "            bx = px",
    "            by = py - 10.0 - e.height",
    "            cr.set_source_rgba(PANEL_RED[0], PANEL_RED[1], PANEL_RED[2], 0.95)",
    "            cr.rectangle(bx - 4.0, by + e.y_bearing - 3.0, e.width + 8.0, e.height + 6.0)",
    "            cr.fill()",
    "            cr.set_source_rgba(1.0, 1.0, 1.0, 1.0)",
    "            cr.move_to(bx, by)",
    "            cr.show_text(lab)",
    "    return False",
    'win.connect("draw", on_draw)',
    "",
    "def on_map(_w, _e):",
    "    try:",
    '        log("XID:0x%x" % _w.get_window().get_xid())',
    "    except Exception:",
    '        log("XID:0x0")',
    '    log("SHOWN:1")',
    "    return False",
    'win.connect("map-event", on_map)',
    "",
    "def on_timeout():",
    "    Gtk.main_quit()",
    "    return False",
    "GLib.timeout_add_seconds(DURATION_S, on_timeout)",
    "win.show_all()",
    "try:",
    "# E2: PyGObject 签名是三参 (region, offset_x, offset_y)——二参运行时抛 TypeError 被下方 except",
    "# 吞掉，空 input shape 从未生效，透明覆盖窗反而拦截用户点击",
    "    win.get_window().input_shape_combine_region(cairo.Region(), 0, 0)",
    "except Exception as e:",
    '    log("SHAPE-FAIL:" + str(e))',
    "Gtk.main()",
    'log("CLOSE:timeout")',
  ].join("\n");
}

// X 会话环境发现 + python 依赖探测（纯函数，一次 sshRun 跑完，典型 1-3s）。
// 发现级联：ps 进程行找 Xwayland/Xorg（一行同时拿 :N 与 -auth 路径）→ /tmp/.X11-unix/X<N> 兜底
// → XAUTHORITY glob 兜底（mutter-Xwaylandauth.* → gdm/Xauthority → ~/.Xauthority）；全落空 =
// 无活动图形会话（exit 61，与 screenshot 的 no-session 语义一致）。依赖分级：none（缺 python3-gi）
// → gi（缺 cairo 导入）→ gi-cairo（gi 在场但 cairo 外来类型转换不可用，即缺 python3-gi-cairo）
// → conv（转换可用，屏幕探测通过后置 ok；探测失败置 screen，属会话/xauth 问题而非依赖缺失）。
// 任一失败 exit 62 且 stderr 带 "dep <分级>" 标记，与 classifyAnnotateFailure 两端同源；成功路径
// 以显式 exit 0 收尾（E1 防回归：末命令若写 `条件 && { exit 62; }` 短路形态，条件为假时整体返回
// 1 即脚本退出码，健康真机预检恒失败——单测有真 sh + 桩 ps/python3 的端到端回归钉住）。
// 输出结构化协议：RS_ANNOTATE_DISPLAY / RS_ANNOTATE_XAUTH / RS_ANNOTATE_SCREEN / RS_ANNOTATE_PY
// / RS_ANNOTATE_NO_SESSION（stdout，供 parseAnnotateEnv 解析）。注意：自身命令行含 rs-annotate
// 字样，进程行解析先排除，防止 ssh 会话自身的 shell 进程被当成 X 服务进程解析。
export function annotateEnvDiscoveryCommand() {
  return [
    'DISP=""; AUTH=""',
    "T=$(mktemp /tmp/rs-annotate-XXXXXX) || exit 1",
    'ps -eo args= >"$T" 2>/dev/null',
    "while IFS= read -r line; do",
    '  case "$line" in *rs-annotate*) continue ;; esac',
    '  case "$line" in *Xwayland*|*Xorg*) ;; *) continue ;; esac',
    '  prev=""',
    "  for w in $line; do",
    '    case "$w" in :[0-9]*) [ -z "$DISP" ] && DISP="$w" ;; esac',
    '    if [ "$prev" = "-auth" ] && [ -z "$AUTH" ]; then AUTH="$w"; fi',
    '    prev="$w"',
    "  done",
    'done <"$T"',
    'rm -f "$T"',
    'if [ -z "$DISP" ] && [ -d /tmp/.X11-unix ]; then',
    "  for f in /tmp/.X11-unix/X*; do",
    '    n="${f#/tmp/.X11-unix/X}"',
    '    case "$n" in *[!0-9]*) continue ;; esac',
    '    DISP=":$n"; break',
    "  done",
    "fi",
    'UID_N=$(id -u 2>/dev/null); UID_N="${UID_N:-0}"',
    'if [ -z "$AUTH" ]; then',
    "  for g in /run/user/$UID_N/.mutter-Xwaylandauth.* /run/user/$UID_N/gdm/Xauthority \"$HOME/.Xauthority\"; do",
    '    if [ -f "$g" ]; then AUTH="$g"; break; fi',
    "  done",
    "fi",
    '[ -n "$DISP" ] && echo "RS_ANNOTATE_DISPLAY=$DISP"',
    '[ -n "$AUTH" ] && echo "RS_ANNOTATE_XAUTH=$AUTH"',
    'if [ -z "$DISP" ]; then',
    '  echo "RS_ANNOTATE_NO_SESSION=1"',
    "  echo no-session >&2",
    "  exit " + EXIT_NO_SESSION,
    "fi",
    "PY=none",
    "python3 -c 'import gi' >/dev/null 2>&1 && PY=gi",
    '[ "$PY" = gi ] && python3 -c \'import cairo\' >/dev/null 2>&1 && PY=gi-cairo',
    "[ \"$PY\" = gi-cairo ] && python3 -c 'import gi; from gi.repository import Gtk; import cairo; cairo.Region()' >/dev/null 2>&1 && PY=conv",
    'if [ "$PY" = conv ]; then',
    '  if [ -n "$AUTH" ]; then',
    '    OUT=$(GDK_BACKEND=x11 DISPLAY="$DISP" XAUTHORITY="$AUTH" python3 -c \'' + PY_PROBE + "' 2>/dev/null)",
    "  else",
    "    OUT=$(GDK_BACKEND=x11 DISPLAY=\"$DISP\" python3 -c '" + PY_PROBE + "' 2>/dev/null)",
    "  fi",
    "  if [ $? -eq 0 ]; then",
    "    PY=ok",
    '    case "$OUT" in RS_ANNOTATE_SCREEN=*) echo "$OUT" ;; esac',
    "  else",
    "    PY=screen",
    "  fi",
    "fi",
    'echo "RS_ANNOTATE_PY=$PY"',
    "if [ \"$PY\" != ok ]; then",
    '  echo "dep $PY" >&2',
    "  exit " + EXIT_MISSING_DEPS,
    "fi",
    "exit 0",
  ].join("\n");
}

// 解析 annotateEnvDiscoveryCommand 的 stdout（纯函数，对抗样本不抛错）。
// 返回 { display, xauthority, noSession, py, screenW, screenH }。
export function parseAnnotateEnv(stdout) {
  const out = { display: null, xauthority: null, noSession: false, py: "none", screenW: 0, screenH: 0 };
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key === "RS_ANNOTATE_DISPLAY" && out.display === null) out.display = val;
    else if (key === "RS_ANNOTATE_XAUTH" && out.xauthority === null) out.xauthority = val;
    else if (key === "RS_ANNOTATE_NO_SESSION") out.noSession = true;
    else if (key === "RS_ANNOTATE_PY" && val !== "") out.py = val;
    else if (key === "RS_ANNOTATE_SCREEN") {
      const m = /^(\d+)x(\d+)$/.exec(val);
      if (m) {
        out.screenW = Number(m[1]);
        out.screenH = Number(m[2]);
      }
    }
  }
  return out;
}

// 覆盖窗启动命令（纯函数）：setsid 脱离会话后台启动（缺 setsid 退回 nohup，与后台任务同策略），
// 标记独立存活 DURATION_S 秒后自灭（SIGHUP 不及）。ssh 命令不再"立即返回"——尾部内联短窗存活
// 确认段（sleep ANNOTATE_ALIVE_WAIT_SECONDS → tail 诊断日志尾部 → 哨兵标记回传），同一条命令、
// 同一次 ssh 连接完成，供 mcp-server 端 parseAnnotateAlive 做 SHOWN/traceback 门槛（false success
// 堵口：E4 真机教训——覆盖窗启动即崩时旧代码仍报成功）。stdin 通道不参与（sudo 前奏机制专用）
// ——python 脚本经单引号界定符 heredoc 内联在命令文本里；诊断事件重定向到瞬时日志文件并经
// RS_ANNOTATE_LOG 回传路径，便于真机排查。display/xauthority 值虽来自远端发现结果，仍过白名单
// 消毒再进单引号串（ARCHITECTURE §6）。
export function annotateLaunchCommand({ script, display = "", xauthority = "" } = {}) {
  const d = sanitizeAnnotateDisplay(display);
  const x = sanitizeAuthPath(xauthority);
  let env = "GDK_BACKEND=x11";
  if (d !== "") env += " DISPLAY='" + d + "'";
  if (x !== "") env += " XAUTHORITY='" + x + "'";
  return [
    "L=$(mktemp /tmp/rs-annotate-XXXXXX) || exit 1",
    "if command -v setsid >/dev/null 2>&1; then RUN=setsid; else RUN=nohup; fi",
    env + ' $RUN python3 - >"$L" 2>&1 <<\'RS_PY_EOF\' &',
    String(script ?? ""),
    "RS_PY_EOF",
    'echo "RS_ANNOTATE_LAUNCH=1 RS_ANNOTATE_LOG=$L"',
    "# 短窗存活确认：等 SHOWN 事件落地后回传日志尾部（tail 失败不阻断，空段=未确认由远端判定）",
    "sleep " + ANNOTATE_ALIVE_WAIT_SECONDS,
    'echo "RS_ANNOTATE_ALIVE_BEGIN"',
    'tail -n ' + ANNOTATE_ALIVE_TAIL_LINES + ' "$L" 2>/dev/null',
    'echo "RS_ANNOTATE_ALIVE_END"',
  ].join("\n");
}

// 解析 launch stdout 中的存活确认段（纯函数，对抗样本不抛错）：哨兵之间为启动日志尾部。
// shown = SHOWN:1 事件在场；traceback = Python 崩溃形态在场（Traceback 头行 / File "<stdin>" /
// SyntaxError——从 stdin 跑的语法错误没有 Traceback 头行，需单独捕捉；普通 GTK 警告不算，防误杀）。
// 哨兵缺失（传输截断/旧形态）= 确认段未回传 → 保守判未确认（shown=false），由门槛定为失败。
export function parseAnnotateAlive(stdout) {
  const m = /RS_ANNOTATE_ALIVE_BEGIN\r?\n([\s\S]*?)\r?\n?RS_ANNOTATE_ALIVE_END/.exec(String(stdout ?? ""));
  const logTail = m ? m[1].replaceAll("\r", "").trim() : "";
  return {
    shown: logTail.includes("SHOWN:1"),
    traceback: /Traceback|SyntaxError|File "<stdin>"/.test(logTail),
    logTail,
  };
}

// 存活确认未过 → 面向 agent 的定形文案（附日志关键行摘录，保尾截断防刷屏）。两分支：
// traceback 在场（崩溃关键行为主证据）与 SHOWN 缺席（短窗内未见 map 事件，可能启动即挂或
// X 会话/合成器问题）。摘录缺失（哨兵未回传）时给 exec 兜底指引（RS_ANNOTATE_LOG 路径在
// launch stdout 前段，mcp-server 回执失败信息可另行附带）。
export function annotateAliveFailureMessage(alive) {
  const lines = String(alive?.logTail ?? "").split("\n").filter((l) => l.trim() !== "");
  const excerpt = lines.slice(-ANNOTATE_ALIVE_EXCERPT_LINES);
  const excerptText =
    excerpt.length > 0
      ? `\n日志关键行：\n${excerpt.join("\n")}`
      : "\n（启动日志尾部未回传；可 exec 查看启动回执中 RS_ANNOTATE_LOG 指向的文件定位原因）";
  if (alive?.traceback) {
    return (
      "远程覆盖窗脚本抛出 Python traceback（启动/显示过程崩溃），本轮回执不报成功：" +
      `${excerptText}\n常见原因：远端 PyGObject/GTK 绑定差异或依赖不全；请按 traceback 处理后重试。`
    );
  }
  return (
    `远程覆盖窗未在 ${ANNOTATE_ALIVE_WAIT_SECONDS} 秒短窗内确认显示（SHOWN 事件缺席），本轮回执不报成功：` +
    `${excerptText}\n可能为启动即崩溃或 X 会话/合成器问题；排查后重试，或改用 screenshot/exec 复核远程桌面状态。`
  );
}

// 失败分类 → 面向 agent 的定形文案（对齐 parseScreenshotFailure 风格）。
// stderr 标记是主判据，退出码兜底（stderr 被 ssh 包装污染时仍可分类）。
export function classifyAnnotateFailure(stderr, code) {
  const s = String(stderr ?? "");
  if (s.includes("no-session") || code === EXIT_NO_SESSION) {
    return (
      "远程没有活动图形会话，无法标注（X 会话发现级联全部落空：无 Xwayland/Xorg 进程且 /tmp/.X11-unix 为空）。" +
      "标注画在桌面会话的物理屏幕上，需要有桌面登录的主机；无头服务器请改用 exec 输出文本信息，或先在远程自建虚拟显示（如 xvfb）。"
    );
  }
  if (s.includes("dep none") || /No module named ['"]?gi['"]?/i.test(s)) {
    return (
      "远程缺 python3-gi（GTK3 绑定），无法标注。安装后重试：`sudo apt install python3-gi`" +
      "（Ubuntu 桌面版默认在场，服务器版/精简镜像常缺）。"
    );
  }
  if (s.includes("dep gi") || /No module named ['"]?cairo['"]?|could not find foreign type Region/i.test(s)) {
    return (
      "远程 python3-gi 在场但 cairo 绑定不可用（典型原因：缺 python3-gi-cairo——标注窗口的点击穿透依赖其 Region 类型转换，纯 X11 会话同样需要）。" +
      "安装后重试：`sudo apt install python3-gi-cairo`。"
    );
  }
  if (s.includes("RGBA-VISUAL:missing") || code === EXIT_NO_RGBA) {
    return (
      "远程显示环境不提供 rgba visual（合成器未开合成/不支持），透明标注窗无法正确显示。" +
      "请在标准 X11 桌面会话下重试，或启用合成器后再试。"
    );
  }
  if (s.includes("dep screen") || /cannot open display|No protocol specified|Authorization required/i.test(s)) {
    return (
      `远程屏幕打开失败（会话属主或 xauth 权限）：${s.trim() || "DISPLAY 连接被拒"}。` +
      "标注只能画在 SSH 登录用户自己的图形会话上；跨用户时请在会话属主下执行，或配置 xauth。"
    );
  }
  return `远程标注失败：${s.trim() || `exit ${code}`}`;
}
