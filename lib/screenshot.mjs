// 远程屏幕截图域（0.16.0 引入；0.17.0 GNOME 分支换 portal 备胎；0.17.x E3 管道堵口+会话类型守卫）：
// 级联截图命令构建、portal python 脚本构建、失败分类、PNG 元信息解析。
// 设计要点：PNG 字节直接走远端 ssh stdout → sshRun(raw) 内存 Buffer → base64 进 MCP 图片回执，
// 本机永不落盘；远端仅瞬时落盘、同命令内用完即删——两类：①各采集分支统一的 /tmp 瞬时中转文件
// （E3：POSIX sh 无 pipefail，`采集器 | finish` 管道退出码取自 finish(cat)，采集器失败被吞成
// "exit 0 + 空 stdout" 假成功——isPng 拦截后报"不是 PNG"掩盖真实根因、且后续分支永不尝试；
// 改采集器原生写 $T、finish < "$T"，采集退出码可判定；scrot/portal 分支先例推广到全部分支）；
// ②GNOME portal 路径在 ~/图片 的源文件（事实性修正，非静默：portal 只认文件 URI、无法流式，
// 属平台限制而非实现偷懒；python 读回后立即 os.remove，见 screenshotPortalScript）。
// 会话类型守卫（E3）：Wayland 信号在场（WAYLAND_DISPLAY 或 wayland socket，级联内单源为 WL）时
// 跳过 X11 采集器（分支 3）——XWayland rootless 的根窗口不含真实桌面，免 cookie 配置下会抓到
// 空图/X 窗口图的合法 PNG 假成功（isPng 拦不住）；纯 X11 会话（信号缺席）行为不变。
// GNOME 分支史：原第 4 分支为 gdbus 直连 org.gnome.Shell.Screenshot——GNOME 47+/50 封杀该直连
// （Ubuntu 26.04 / GNOME 50.1 真机实证 GDBus.Error:AccessDenied: Screenshot is not allowed），
// 整体替换为 xdg-desktop-portal 非交互截图（标准异步协议：固定 handle_token → 订阅 Response →
// 拿 file:// URI → unquote → 读 PNG；真机验证非沙盒进程 interactive:false 无弹窗直接成功）。
// 本模块只做纯构建与解析；ssh 执行、base64 编码、回执组装由 mcp-server 完成。

// 原始 PNG 字节上限：截图是"给人看/给模型看"的数据，超限说明分辨率/内容异常，
// 引导降采样而不是硬塞进上下文（图片 token 按尺寸计，大头图纯浪费）
export const SHOT_MAX_BYTES = 15 * 1024 * 1024;
// 默认降采样目标宽度（px）：需要远程有 ImageMagick（magick/convert），无则原图直传。
// 0 = 原始尺寸。UI 截图 1600px 宽对模型识读足够，省带宽也省图片 token
export const SHOT_DEFAULT_MAX_WIDTH = 1600;

// 级联脚本的 stderr 标记前缀与退出码（与 parseScreenshotFailure 两端同源）
const SHOT_MARK = "__RS_SHOT__:";
const EXIT_NO_SESSION = 61; // 无活动图形会话（DISPLAY/WAYLAND 均未设置；portal 的会话总线连不上亦复用此码）
const EXIT_NO_TOOL = 60;    // 有会话但缺截图工具

// 采集器真实失败（0.17.x E3）：采集器在场但退出非 0。管道堵口前该形态被 `采集器 | finish` 管道
// 吞成"exit 0 + 空 stdout"假成功，或误落 60"缺工具"（工具明明在场，文案误导）。67 与 60/61/62-66
// 不冲突（62-66 在 annotate 域另有含义，同号不同义为先例）；标记与退出码和 parseScreenshotFailure
// 两端同源（§11"文本×常量"约定）
export const EXIT_CAPTURE_FAILED = 67;        // 采集器在场但执行失败
export const CAPTURE_MARK_FAILED = "capture-failed"; // stderr 标记形态：capture-failed: <采集器名>

// portal 分支失败退出码族（0.17.0）：与上方 EXIT_NO_* 同域消费，各 sshRun 独立解析互不冲突
// （62-66 在 annotate 域另有含义，同号不同义为先例）。与下方 PORTAL_MARK_* 及
// parseScreenshotFailure 两端同源：python 脚本经字符串插值消费（§11"文本×常量"约定）。
export const EXIT_PORTAL_DENIED = 62;    // portal 拒绝/不可用（response≥2 或 dbus call 抛错）
export const EXIT_PORTAL_CANCELLED = 63; // 用户取消（response==1）
export const EXIT_PORTAL_TIMEOUT = 64;   // 等待窗内无 Response（portal 挂起/过旧）
export const EXIT_PORTAL_NO_FILE = 65;   // 成功回执但 URI 缺失/文件缺失或不可读
export const EXIT_PORTAL_DEPS = 66;      // 远端缺 python3-gi（Gio 绑定不可用）

// portal 失败标记（stderr，SHOT_MARK 前缀之后）：主判据；上方退出码兜底（两端同源）
export const PORTAL_MARK_DENIED = "portal-denied";
export const PORTAL_MARK_CANCELLED = "portal-cancelled";
export const PORTAL_MARK_TIMEOUT = "portal-timeout";
export const PORTAL_MARK_NO_FILE = "portal-no-file";
export const PORTAL_MARK_DEPS = "portal-deps";

// portal 数值/标识单源：python 脚本经插值消费；PORTAL_WAIT_SECONDS 还进 parseScreenshotFailure
// 文案（"未在 N 秒内回执"），改任一侧数值两侧自动跟随
export const PORTAL_WAIT_SECONDS = 6;       // Response 等待兜底窗（dbus call 5s 超时之上再给余量）
export const PORTAL_CALL_TIMEOUT_MS = 5000; // dbus call_sync 同步超时
// 固定 handle_token：request 对象路径可预测是"先订阅 Response 再调方法"协议的前提；
// 路径含本连接 unique name（:1.107 → 1_107），并发 ssh 连接天然不撞
export const PORTAL_HANDLE_TOKEN = "rs_shot";
// 级联内嵌 portal 脚本的 heredoc 界定符（单引号界定 → python 源码逐字直通，不经 shell 展开）
export const PORTAL_HEREDOC_EOF = "RS_SHOT_PORTAL_EOF";

// display 参数白名单消毒：DISPLAY 形态本就受限（:0、host:0、wayland-0），剔除其余字符
// 防注入（display 会被写进远端 shell 的双引号串与导出语句）。与 ssh.mjs sanitizeHostName
// 同思路但字符集不同（DISPLAY 含冒号），不共用。
function sanitizeDisplay(display) {
  return String(display ?? "").replace(/[^A-Za-z0-9_:@.-]/g, "").slice(0, 64);
}

// portal 非交互截图 python 脚本（纯函数，可单测，无参——全部数值/标识经插值注入）。
// stdout 纪律（raw 通道干净的前提）：PNG 字节外一个字节都不写——诊断/日志只走 stderr 标记
// （SHOT_MARK 前缀 + PORTAL_MARK_*，与 parseScreenshotFailure 两端同源），脚本内不出现任何 print()。
// 协议（真机验证形态，Ubuntu GNOME 50.1）：bus_get_sync 会话总线 → 固定 handle_token 算出
// request 路径 → 先订阅 org.freedesktop.portal.Request.Response → 再调 Screenshot
// （interactive:false 对非沙盒进程无弹窗直接成功）→ 拿 file:// URI → unquote（portal 保存到
// ~/图片 等目录，URI 百分号编码）→ 读 PNG → 写 stdout → 立即删源文件（portal 路径独有的
// 远端瞬时落盘例外，见模块头注释；删除失败不回滚截图，PNG 已在手，残余仅 /tmp 级无害）。
// 失败出口：每一形态 stderr 标记 + 非零退出码（EXIT_PORTAL_* 族 + 61 复用），绝不静默退 0——
// 退出码 0 而 stdout 为空会被级联当成功假阳性，堵死（退出码经级联 `exit "$PC"` 原样传播）。
// 会话总线连不上（socket 在场但失效等）→ 复用 no-session 标记与 61 退出码，与级联既有
// 分类同文案（不新增形态）。
export function screenshotPortalScript() {
  const M = JSON.stringify(SHOT_MARK);
  // stderr 诊断行构造器：生成 `sys.stderr.write("__RS_SHOT__:" + "<mark>: " + <expr> + "\n")`
  const err = (mark, expr) =>
    "    sys.stderr.write(" + M + ' + "' + mark + ': " + ' + expr + ' + "\\n")';
  return [
    "import os",
    "import sys",
    "from urllib.parse import unquote",
    "try:",
    "    import gi",
    "    from gi.repository import Gio, GLib",
    "except Exception as e:",
    err(PORTAL_MARK_DEPS, '"python3-gi/Gio 不可用: " + str(e)'),
    "    sys.exit(" + EXIT_PORTAL_DEPS + ")",
    "try:",
    "    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)",
    "except Exception as e:",
    err("no-session", '"无法连接会话总线: " + str(e)'),
    "    sys.exit(" + EXIT_NO_SESSION + ")",
    'TOKEN = "' + PORTAL_HANDLE_TOKEN + '"',
    'sender = bus.get_unique_name()[1:].replace(".", "_")',
    'req_path = "/org/freedesktop/portal/desktop/request/%s/%s" % (sender, TOKEN)',
    "loop = GLib.MainLoop()",
    "res = {}",
    "def on_response(_c, _s, _p, _i, _sig, params):",
    '    res["response"] = params[0]',
    '    res["values"] = dict(params[1])',
    "    loop.quit()",
    'bus.signal_subscribe(None, "org.freedesktop.portal.Request", "Response", req_path, None, Gio.DBusSignalFlags.NONE, on_response)',
    "try:",
    '    bus.call_sync("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop",',
    '        "org.freedesktop.portal.Screenshot", "Screenshot",',
    '        GLib.Variant("(sa{sv})", ("", {"handle_token": GLib.Variant("s", TOKEN),',
    '        "interactive": GLib.Variant("b", False)})), None, Gio.DBusCallFlags.NONE, ' + PORTAL_CALL_TIMEOUT_MS + ", None)",
    "except Exception as e:",
    err(PORTAL_MARK_DENIED, "str(e)"),
    "    sys.exit(" + EXIT_PORTAL_DENIED + ")",
    "GLib.timeout_add_seconds(" + PORTAL_WAIT_SECONDS + ", loop.quit)",
    "loop.run()",
    'if "response" not in res:',
    err(PORTAL_MARK_TIMEOUT, '"等待 ' + PORTAL_WAIT_SECONDS + ' 秒内无 Response"'),
    "    sys.exit(" + EXIT_PORTAL_TIMEOUT + ")",
    'response = res["response"]',
    'values = res.get("values") or {}',
    "if response == 1:",
    err(PORTAL_MARK_CANCELLED, '"远端取消（response=1）"'),
    "    sys.exit(" + EXIT_PORTAL_CANCELLED + ")",
    "if response != 0:",
    err(PORTAL_MARK_DENIED, '"portal 拒绝（response=%s）" % (response,)'),
    "    sys.exit(" + EXIT_PORTAL_DENIED + ")",
    'uv = values.get("uri")',
    "if uv is None:",
    err(PORTAL_MARK_NO_FILE, '"成功回执但缺 uri"'),
    "    sys.exit(" + EXIT_PORTAL_NO_FILE + ")",
    'uri = uv.unpack() if hasattr(uv, "unpack") else str(uv)',
    "path = unquote(str(uri))",
    'if path.startswith("file://"):',
    "    path = path[7:]",
    "try:",
    '    with open(path, "rb") as f:',
    "        data = f.read()",
    "except Exception as e:",
    err(PORTAL_MARK_NO_FILE, '"读取失败 " + path + ": " + str(e)'),
    "    sys.exit(" + EXIT_PORTAL_NO_FILE + ")",
    "try:",
    "    os.remove(path)",
    "except OSError:",
    "    pass",
    "if not data:",
    err(PORTAL_MARK_NO_FILE, '"空文件 " + path'),
    "    sys.exit(" + EXIT_PORTAL_NO_FILE + ")",
    "sys.stdout.buffer.write(data)",
    "sys.stdout.buffer.flush()",
  ].join("\n");
}

// 级联截图脚本（纯函数，可单测）。诊断只走 stderr，PNG 只走 stdout（raw 通道干净的前提）。
// 环境补齐：ssh 非登录会话缺 WAYLAND_DISPLAY/DBUS_SESSION_BUS_ADDRESS 是常态，按标准路径推导。
// 分支顺序：macOS → Wayland(grim) → X11(import/maim/scrot，仅纯 X11 会话) → GNOME/Wayland 桌面
// portal（python 脚本经 heredoc 内嵌；远端瞬时落盘两类：各采集分支统一的 /tmp 中转文件与
// portal 的 ~/图片 源文件，读回/用完即删）。
// E3 修复（0.17.x）：①管道堵口——POSIX sh 无 pipefail，`采集器 | finish` 退出码取自 finish(cat)，
// 采集器失败被吞成"exit 0 + 空 stdout"假成功；改采集器原生写 $T、finish < "$T"，采集退出码可
// 判定（scrot/portal 先例推广到全部分支，stdout 纯净性契约不变：成功路径仍走 finish→stdout）。
// ②会话类型守卫——Wayland 信号在场（WL 单源判据）时跳过 X11 分支：XWayland rootless 的根窗口
// 不含真实桌面，免 cookie 配置下会抓到空图/X 窗口图的合法 PNG 假成功；纯 X11 会话（信号缺席）
// 行为不变。③采集器真实失败经 CAPFAIL 登记落 capture-failed(67) 定形分类，不再被吞成假成功或
// 误报 60 缺工具。
// maxWidth：0 = 原始尺寸；>0 且远端有 magick/convert 时经 finish() 管道降采样（宽 ≤ N，等比）。
export function screenshotCascadeScript({ display = "", maxWidth = SHOT_DEFAULT_MAX_WIDTH } = {}) {
  const safeDisplay = sanitizeDisplay(display);
  const mw = Math.max(0, Math.floor(Number(maxWidth) || 0));
  return [
    'mark() { echo "' + SHOT_MARK + '$1" >&2; }',
    'has() { command -v "$1" >/dev/null 2>&1; }',
    // 降采样出口：PNG 从 stdin 进，按需经 ImageMagick 缩宽后上 stdout；无 IM 则原样透传
    "finish() { if [ -n \"$CONV\" ]; then \"$CONV\" - -resize \"${MW}x\" png:-; else cat; fi; }",
    // 会话探测采集必须先于 DISPLAY 兜底导出（0.17.x E1 行为修复）：OD/OW 反映远端真实会话
    // 环境——若在兜底导出之后采集，DISPLAY 已被兜底成非空，末段 `[ -z "$OD" ]` 恒假，
    // no-session 分类（61）不可达，无会话主机会被误报为"缺截图工具，装 imagemagick/grim"
    "D='" + safeDisplay + "'; OD=\"${DISPLAY:-}\"; OW=\"${WAYLAND_DISPLAY:-}\"",
    "DISPLAY=\"${D:-${DISPLAY:-:0}}\"; export DISPLAY",
    "UID_N=$(id -u 2>/dev/null); UID_N=\"${UID_N:-0}\"",
    'XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$UID_N}"; export XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"; export DBUS_SESSION_BUS_ADDRESS',
    // CAPFAIL：记录最后一个真实失败（在场但退出非 0）的采集器名——终判据此落 capture-failed(67)，
    // 不误报 60"缺工具"；分支失败也可能源于 finish（IM 降采样）环节，采集器原始 stderr 随级联
    // stderr 原样透传给解析端（xauth 等精准形态在解析端优先命中）
    'MW=' + mw + '; CONV=""; CAPFAIL=""',
    'if [ "$MW" != "0" ]; then if command -v magick >/dev/null 2>&1; then CONV=magick; elif command -v convert >/dev/null 2>&1; then CONV=convert; fi; fi',
    // Wayland 信号判据单源（E3 会话类型守卫）：WL 非空 = Wayland 在场（WAYLAND_DISPLAY 或
    // wayland socket）。分支 2/3 共用同一判据（互斥完备：判据漂移即守卫失效）
    'WL=""; if [ -n "$OW" ] || [ -S "$XDG_RUNTIME_DIR/wayland-0" ] || [ -S "$XDG_RUNTIME_DIR/wayland-1" ]; then WL=1; fi',
    // 采集管道堵口（E3）：统一 `采集器 "$T" && finish < "$T"` 形态——POSIX sh 无 pipefail，
    // `采集器 | finish` 的退出码取自 finish(cat)，采集器失败被吞成"exit 0 + 空 stdout"假成功
    // （isPng 报"不是 PNG"掩盖真实根因，且 `&& exit 0` 提前结束级联，后续分支永不尝试）；
    // 采集器原生写文件是其标准调用形态（与 stdout 重定向形态同一二进制路径），$T 用完即删
    // 1) macOS：screencapture 原生写文件（-x 静默）
    'if [ "$(uname -s)" = "Darwin" ] && has screencapture; then T=$(mktemp /tmp/rs-shot-XXXXXX.png) || exit 1; if screencapture -x "$T" && finish < "$T"; then rm -f "$T"; exit 0; fi; rm -f "$T" 2>/dev/null; CAPFAIL=screencapture; fi',
    // 2) Wayland wlroots（Sway/Hyprland/Kali-Wayland 等）：wayland 信号在场才尝试 grim（原生写文件）；
    //    失败不提前终止级联——落到分支 4 portal 兜底
    'if [ -n "$WL" ] && has grim; then WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-0}"; export WAYLAND_DISPLAY; T=$(mktemp /tmp/rs-shot-XXXXXX.png) || exit 1; if grim "$T" && finish < "$T"; then rm -f "$T"; exit 0; fi; rm -f "$T" 2>/dev/null; CAPFAIL=grim; fi',
    // 3) X11：import（ImageMagick）→ maim → scrot（瞬时临时文件，用完即删）。E3 会话类型守卫：
    //    仅纯 X11 会话（WL 空）才尝试——Wayland 会话整段跳过，全程不碰 X11 采集器（XWayland
    //    rootless 根窗口不含真实桌面，免 cookie 配置下会抓到空图/X 窗口图的合法 PNG 假成功，
    //    isPng 拦不住）；守卫只作用于 Wayland 信号在场的机器，纯 X11 行为不变
    'if [ -z "$WL" ]; then',
    'if has import; then T=$(mktemp /tmp/rs-shot-XXXXXX.png) || exit 1; if import -window root "$T" && finish < "$T"; then rm -f "$T"; exit 0; fi; rm -f "$T" 2>/dev/null; CAPFAIL=import; fi',
    'if has maim; then T=$(mktemp /tmp/rs-shot-XXXXXX.png) || exit 1; if maim "$T" && finish < "$T"; then rm -f "$T"; exit 0; fi; rm -f "$T" 2>/dev/null; CAPFAIL=maim; fi',
    'if has scrot; then T=$(mktemp /tmp/rs-shot-XXXXXX.png) || exit 1; if scrot "$T" && finish < "$T"; then rm -f "$T"; exit 0; fi; rm -f "$T" 2>/dev/null; CAPFAIL=scrot; fi',
    "fi",
    // 4) GNOME/Wayland 桌面：xdg-desktop-portal 非交互截图（原 gdbus 直连 org.gnome.Shell.Screenshot
    //    在 GNOME 47+/50 被封杀——真机实证 AccessDenied——整体替换；portal 是标准接口且桌面无关，
    //    真机验证非沙盒进程 interactive:false 无弹窗直接成功）。会话总线 socket 在场才尝试：
    //    无会话主机不在此误报 portal 依赖问题，落到下方 no-session 分类（与旧分支失败落点一致）。
    //    python stdout → /tmp 中转文件 → finish（降采样）→ 级联 stdout；不走 `python | finish` 管道
    //    是因为管道退出码取自 finish（cat），python 的非零退出码会被吞成"stdout 空却 exit 0"的
    //    假成功——中转文件让 EXIT_PORTAL_* 失败码经 else 分支 `exit "$PC"` 原样传播给解析端。
    //    （该形态即 E3 把全部采集分支统一过去的先例。）
    'if has python3 && [ -S "$XDG_RUNTIME_DIR/bus" ]; then T=$(mktemp /tmp/rs-shot-XXXXXX.png) || exit 1',
    'if python3 - <<\'' + PORTAL_HEREDOC_EOF + '\' > "$T"; then',
    screenshotPortalScript(),
    PORTAL_HEREDOC_EOF,
    'if finish < "$T"; then rm -f "$T"; exit 0; fi; rm -f "$T" 2>/dev/null',
    'else PC=$?; rm -f "$T" 2>/dev/null; exit "$PC"; fi',
    "fi",
    // 失败分类（终判序：无会话 → 采集器失败 → 缺工具）：61 无活动图形会话（OD/OW 采集于 :0 兜底
    // 之前，二者均空即无会话——更根因的分类，优先于 CAPFAIL）；67 采集器在场但真实失败（E3 管道
    // 堵口后采集退出码可判定，"已装但失败"不再被吞成假成功或误报缺工具）；60 有会话但缺工具
    'if [ -z "$OD" ] && [ -z "$OW" ]; then mark no-session; exit ' + EXIT_NO_SESSION + '; fi',
    'if [ -n "$CAPFAIL" ]; then mark "capture-failed: $CAPFAIL"; exit ' + EXIT_CAPTURE_FAILED + '; fi',
    'mark no-tool; exit ' + EXIT_NO_TOOL + ';',
  ].join("\n");
}

// 失败分类 → 面向 agent 的定形文案（含下一步动作与安装命令）。
// stderr 与退出码双判据：标记是主判据，退出码兜底（stderr 被 ssh 包装污染时仍可分类）。
export function parseScreenshotFailure(stderr, code) {
  const s = String(stderr ?? "");
  if (s.includes("no-session") || code === EXIT_NO_SESSION) {
    return (
      "远程没有活动图形会话，无法截图（DISPLAY/WAYLAND_DISPLAY 均未设置，已尝试兜底 DISPLAY=:0）。" +
      "截图需要有桌面登录会话的主机；无头服务器请改用 exec 输出文本信息，或先在远程自建虚拟显示（如 xvfb）。"
    );
  }
  if (s.includes("no-tool") || code === EXIT_NO_TOOL) {
    return (
      "远程有图形会话但缺少可用的截图工具（按会话类型尝试：macOS screencapture、Wayland grim、" +
      "纯 X11 import/maim/scrot——Wayland 会话跳过 X11 采集器属预期，XWayland 根窗口非真实桌面；" +
      "GNOME/Wayland 桌面另走 xdg-desktop-portal，需 python3 与会话总线在场）。" +
      "任装其一即可：X11 推荐 `sudo apt install imagemagick`；Wayland 推荐 `sudo apt install grim`；" +
      "GNOME/KDE Wayland 桌面通常自带 portal 后端（无需另装）；若报缺 python3-gi 请 `sudo apt install python3-gi`。"
    );
  }
  // portal 失败形态族（0.17.0）：stderr 标记主判据、退出码兜底，python 端经插值与这里同源。
  if (s.includes(PORTAL_MARK_DENIED) || code === EXIT_PORTAL_DENIED) {
    return (
      "远程桌面截图门户（xdg-desktop-portal）拒绝或无法处理截图请求：" + (s.trim() || `exit ${code}`) + "。" +
      "背景：GNOME 47+ 已封禁 org.gnome.Shell.Screenshot 的 dbus 直连，本插件走 portal 标准接口；" +
      "非沙盒进程的 interactive:false 调用不应弹确认框，若远端弹出请检查 xdg-desktop-portal 版本与配置，" +
      "并确认远程用户处于桌面登录会话中。"
    );
  }
  if (s.includes(PORTAL_MARK_CANCELLED) || code === EXIT_PORTAL_CANCELLED) {
    return (
      "远程截图请求被取消（portal Response=1，多为远端弹出了截图确认框且被取消/拒绝）。" +
      "非沙盒进程不应弹确认框——若远端确实弹出，说明该 portal 后端忽略了 interactive:false" +
      "（旧版或定制实现），请让用户放行一次或检查 xdg-desktop-portal 配置后重试。"
    );
  }
  if (s.includes(PORTAL_MARK_TIMEOUT) || code === EXIT_PORTAL_TIMEOUT) {
    return (
      `远程截图请求超时（portal 未在 ${PORTAL_WAIT_SECONDS} 秒内回执）。` +
      "xdg-desktop-portal 服务可能挂起或版本过旧：可在远程执行 `systemctl --user status xdg-desktop-portal` 排查后重试。"
    );
  }
  if (s.includes(PORTAL_MARK_NO_FILE) || code === EXIT_PORTAL_NO_FILE) {
    return (
      "portal 报告截图成功但拿不到截图文件（URI 缺失或文件不存在/不可读）：" + (s.trim() || `exit ${code}`) + "。" +
      "portal 会把截图保存到远程用户目录（如 ~/图片）再返回 file:// URI；请确认远程用户对该目录可读写后重试。"
    );
  }
  if (s.includes(PORTAL_MARK_DEPS) || code === EXIT_PORTAL_DEPS) {
    return (
      "远程缺 python3-gi（portal 截图依赖的 Gio 绑定），无法走 portal 路径。安装后重试：`sudo apt install python3-gi`" +
      "（GNOME 桌面默认在场，服务器版/精简镜像常缺）。"
    );
  }
  if (/authorization required|cannot open display/i.test(s)) {
    return (
      `远程屏幕打开失败（会话属主或 xauth 权限）：${s.trim()}。` +
      "截图只能抓取 SSH 登录用户自己的图形会话；跨用户时请在会话属主下执行，或配置 xauth。"
    );
  }
  // 采集器真实失败形态（0.17.x E3）：采集器在场但退出非 0——管道堵口前该形态被 `采集器 | finish`
  // 管道吞成假成功或误报"缺工具"。置于 xauth 形态之后：采集器失败常因会话权限（authorization
  // required / cannot open display 会随 stderr 透传到此），xauth 文案对根因更精准，优先命中。
  if (s.includes(CAPTURE_MARK_FAILED) || code === EXIT_CAPTURE_FAILED) {
    const tool = (s.match(/capture-failed: *([A-Za-z0-9_-]+)/) || [])[1];
    return (
      `远程截图采集器执行失败${tool ? `（${tool} 在场但运行出错）` : ""}：${s.trim() || `exit ${code}`}。` +
      "可换装其他采集器重试：X11 推荐 `sudo apt install imagemagick`（maim/scrot 任一亦可）；" +
      "Wayland 推荐 `sudo apt install grim`；GNOME/KDE Wayland 桌面通常自带 xdg-desktop-portal 备胎路径" +
      "（需 python3 与会话总线在场，无需另装采集器）。"
    );
  }
  return `截图失败：${s.trim() || `exit ${code}`}`;
}

// PNG 签名校验：防 shell 包装/错误输出混进字节流被当成图片塞进上下文
export function isPng(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  );
}

// PNG IHDR 元信息（宽/高在字节 16-24，大端）：给回执文本一条分辨率元信息，零额外成本
export function pngDimensions(buf) {
  if (!isPng(buf) || buf.length < 24) return null;
  if (buf.toString("latin1", 12, 16) !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
