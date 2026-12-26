"""Measure text using the same libass rasterizer that burns the final subtitles.

S0 uses rendered ink bounds (including outlines), not estimated character widths.
The intentionally conservative layout leaves explicit inter-group spacing.

用最终烧录字幕的同一套 libass 光栅器测量文字。S0 使用含描边的实际墨迹盒，
不用估算字宽。排版故意偏保守，组与组之间留明确间距。

`kana_engine.layout.build_layout` 用 `AssRenderer` 测量并生成事件。
Electron 经 `scripts/export_review.py` 间接调用；`scripts/check_render_parity.py`
直接构造 `AssRenderer`，对比 Python 测量与 ffmpeg 烧录是否一致。
`kana_engine.cli` 不单独暴露本模块。

给 Go/Node 读者的概念：
- `import ctypes as C`：ctypes 从 Python 调用 C 动态库。这里加载 libass。
- `class Image(C.Structure)`：对应 libass 的 `ASS_Image` C 结构体。
- `@lru_cache(maxsize=4096)`：装饰器，缓存函数最近 4096 组参数的返回值。
- `__enter__` / `__exit__`：让对象可用于 `with AssRenderer(...) as r:`。
- ASS 时间戳格式为 `H:MM:SS.CC`，CC 是厘秒（centiseconds）。
- 工程颜色是 `#RRGGBBAA`；ASS 使用 `&HAABBGGRR`，且 alpha 为反相
  （00 不透明，FF 全透明）。
"""
import ctypes as C
import os
import sys
from functools import lru_cache
from pathlib import Path

import numpy as np

from .errors import EngineError
from .runtime import libass_path


class Image(C.Structure):
    """libass `ASS_Image` 链表节点。字段顺序必须与 C 头文件一致。"""
    pass


Image._fields_ = [
    ("w", C.c_int), ("h", C.c_int), ("stride", C.c_int), ("bitmap", C.POINTER(C.c_ubyte)),
    ("color", C.c_uint32), ("dst_x", C.c_int), ("dst_y", C.c_int),
    ("next", C.POINTER(Image)), ("type", C.c_int),
]


def escaped(text):
    """转义 ASS 事件文本中的花括号，并拒绝反斜杠与控制字符。

    输入：text，将写入 Dialogue 的字幕文本。
    输出：`{` / `}` 已转义的字符串。
    失败：含 `\\` 或 ASCII 控制字符时抛
    `EngineError("TEXT_UNSUPPORTED", ...)`。libass 会把反斜杠解释成
    `\\N` / `\\h` 等指令，静默替换会改变原文，因此直接拒绝。
    """
    # libass reliably supports escaped braces. Backslash could form \N/\h;
    # rejecting it preserves the exact text instead of silently substituting.
    if "\\" in text or any(ord(c) < 32 for c in text):
        raise EngineError("TEXT_UNSUPPORTED", "Backslashes/control characters require explicit editing before ASS export")
    return text.replace("{", r"\{").replace("}", r"\}")


def color(value):
    """把 `#RRGGBBAA` 转成 ASS 的 `&HAABBGGRR`。

    输入：value，以 `#` 开头的 8 位十六进制颜色，末两位是 alpha（FF 不透明）。
    输出：ASS 颜色字符串。ASS alpha 反相：工程 AA=FF 时写出 00。
    失败：格式不对时 `int(..., 16)` 会抛 `ValueError`。
    """
    r, g, b, a = [int(value[i:i+2], 16) for i in (1, 3, 5, 7)]
    return f"&H{255-a:02X}{b:02X}{g:02X}{r:02X}"


def header(width, height, family, size=36, outline=2, primary="#FFFFFFFF", stroke="#000000FF"):
    """生成 ASS 文件头：脚本信息、Default 样式、Events 表头。

    输入：
    - width / height：PlayRes，单位像素，须与画布一致。
    - family：字体家族名。
    - size / outline：默认字号与描边像素。
    - primary / stroke：`#RRGGBBAA` 主色与描边色。
    输出：ASS 文本，以 `[Events]` Format 行结束，后面可追加 Dialogue。
    Alignment 为 7（左上），配合 `\\pos` 做绝对定位。
    失败：family 含逗号或换行时抛 `EngineError("FONT_INVALID", ...)`。
    """
    if any(c in family for c in ",\r\n"):
        raise EngineError("FONT_INVALID", "Unsupported font family name")
    return f"""[Script Info]
ScriptType: v4.00+
PlayResX: {width}
PlayResY: {height}
WrapStyle: 2
ScaledBorderAndShadow: yes
Kerning: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,{family},{size},{color(primary)},{color(primary)},{color(stroke)},&HFF000000,0,0,0,0,100,100,0,0,1,{outline},0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""


def timestamp(cs):
    """把厘秒格式化成 ASS 时间戳 `H:MM:SS.CC`。

    输入：cs，非负整数厘秒（1 cs = 10 ms = 10_000 µs）。
    输出：例如 `0:00:01.50` 表示 1.5 秒。
    失败：本函数不校验负数；调用方应传入量化后的非负值。
    """
    seconds, fraction = divmod(cs, 100)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours}:{minutes:02}:{seconds:02}.{fraction:02}"


def event(text, x, y, size, start=0, end=100, primary=None, fill_cs=None, *, curve=None, bounds=None):
    """生成一条绝对定位的 ASS Dialogue 事件。

    输入：
    - text：字幕文本，会经 `escaped` 处理。
    - x / y：`\\pos` 坐标，像素（左上对齐）。
    - size：`\\fs` 字号。
    - start / end：起止时间，单位厘秒。
    - primary：可选 `#RRGGBBAA`，覆盖主色。
    - fill_cs：若给出，则启用卡拉 OK `\\kf`，值为扫过时长（厘秒）。
      未唱的 SecondaryColour 与静态事件同色；已唱主色固定为 `#FFD950`
      （ASS 写作 `&H50D9FF&`）。
    输出：一行 Dialogue，以换行结束。Layer 为 0。
    失败：文本含反斜杠或控制字符时由 `escaped` 抛出。
    """
    override = f"\\an7\\pos({x:.3f},{y:.3f})\\fs{size:.3f}"
    if primary:
        rgba = color(primary)
        override += f"\\1c&H{rgba[4:]}&\\1a&H{rgba[2:4]}&"
    if fill_cs is not None:
        # The unsung secondary colour matches the static event before this run.
        # \\kf 期间：未扫过部分用 SecondaryColour（与唱前静态色相同），
        # 扫过部分用 PrimaryColour（已唱金色）。
        override += f"\\2c&H{rgba[4:]}&\\2a&H{rgba[2:4]}&\\1c&H50D9FF&\\kf{fill_cs}"
    if curve:
        # Rectangle clips support timed interpolation in libass. Each transition
        # starts where the previous one finished, so a pause freezes the sweep.
        left, top, width, height = bounds
        total = sum(weight for _, _, weight in curve)
        def clip(part):
            return (f"\\clip({int(left)-1},{int(top)-1},"
                    f"{round(left + width*part/total) + (1 if part == total else 0)},{int(top+height)+2})")
        override += clip(0)
        done = 0
        for a, b, weight in curve:
            done += weight
            override += f"\\t({(a-start)*10},{(b-start)*10},{clip(done)})"
    return f"Dialogue: {1 if curve else 0},{timestamp(start)},{timestamp(end)},Default,,0,0,0,,{{{override}}}{escaped(text)}\n"


def circle_path(radius):
    """生成 ASS 绘图模式下的圆路径（四段三次贝塞尔）。

    输入：radius，半径，像素。
    输出：以 `m` / `b` 命令组成的路径字符串，圆心在 `(r, r)`，便于
    `\\pos` 把左上角放到目标位置。常数 0.5522847498 是圆的贝塞尔近似系数。
    失败：无。
    """
    r = float(radius)
    k = 0.5522847498 * r
    return (
        f"m {2*r:.2f} {r:.2f} "
        f"b {2*r:.2f} {r+k:.2f} {r+k:.2f} {2*r:.2f} {r:.2f} {2*r:.2f} "
        f"b {r-k:.2f} {2*r:.2f} 0.00 {r+k:.2f} 0.00 {r:.2f} "
        f"b 0.00 {r-k:.2f} {r-k:.2f} 0.00 {r:.2f} 0.00 "
        f"b {r+k:.2f} 0.00 {2*r:.2f} {r-k:.2f} {2*r:.2f} {r:.2f}"
    )


def drawing(path, x, y, start, end, primary="#FFFFFFFF", outline="#000000FF", border=2):
    """生成一条 ASS 绘图 Dialogue，用于倒计时圆点。

    输入：
    - path：`circle_path` 等绘图命令。
    - x / y：`\\pos` 像素坐标。
    - start / end：厘秒。
    - primary / outline：填充与描边色，`#RRGGBBAA`。
    - border：`\\bord` 描边宽度。
    输出：Layer 1 的 Dialogue 行（高于歌词 Layer 0）。`\\p1` 打开绘图模式。
    失败：无。
    """
    rgba = color(primary)
    stroke = color(outline)
    override = (
        f"\\an7\\pos({x:.3f},{y:.3f})\\p1\\bord{border:.3f}"
        f"\\1c&H{rgba[4:]}&\\1a&H{rgba[2:4]}&\\3c&H{stroke[4:]}&\\3a&H{stroke[2:4]}&"
    )
    return f"Dialogue: 1,{timestamp(start)},{timestamp(end)},Default,,0,0,0,,{{{override}}}{path}\n"


class AssRenderer:
    """持有 libass library / renderer，用于测量和栅格化 ASS。"""

    def __init__(self, font_path, family="Noto Sans CJK JP"):
        """加载 libass 并注册指定字体，禁止平台字体回退。

        输入：
        - font_path：字体文件 `pathlib.Path`。
        - family：家族名，默认 `"Noto Sans CJK JP"`。
        输出：无。
        失败：找不到 libass 时抛 `EngineError("RUNTIME_MISSING", ...)`。
        """
        library = libass_path()
        if not library:
            raise EngineError("RUNTIME_MISSING", "libass not found; set KANA_LIBASS")
        # Windows 默认不会从 DLL 自己所在目录继续加载依赖库。libass 旁边还有
        # freetype、harfbuzz 等 DLL，必须先把该目录加入搜索路径。返回值要挂在
        # 实例上，否则目录句柄被回收后搜索路径会失效。
        self._dll_directory = None
        library_path = Path(library)
        if sys.platform == "win32" and library_path.is_file():
            self._dll_directory = os.add_dll_directory(str(library_path.parent))
        self.api = C.CDLL(library)
        signatures = {
            "ass_library_init": ([], C.c_void_p), "ass_library_done": ([C.c_void_p], None),
            "ass_renderer_init": ([C.c_void_p], C.c_void_p), "ass_renderer_done": ([C.c_void_p], None),
            "ass_set_frame_size": ([C.c_void_p, C.c_int, C.c_int], None),
            "ass_set_storage_size": ([C.c_void_p, C.c_int, C.c_int], None),
            "ass_set_fonts": ([C.c_void_p, C.c_char_p, C.c_char_p, C.c_int, C.c_char_p, C.c_int], None),
            "ass_add_font": ([C.c_void_p, C.c_char_p, C.c_char_p, C.c_int], None),
            "ass_read_memory": ([C.c_void_p, C.c_char_p, C.c_size_t, C.c_char_p], C.c_void_p),
            "ass_free_track": ([C.c_void_p], None),
            "ass_render_frame": ([C.c_void_p, C.c_void_p, C.c_longlong, C.POINTER(C.c_int)], C.POINTER(Image)),
        }
        for name, (args, result) in signatures.items():
            fn = getattr(self.api, name); fn.argtypes = args; fn.restype = result
        self.library = self.api.ass_library_init()
        self.renderer = self.api.ass_renderer_init(self.library)
        self.family = family
        data = font_path.read_bytes()
        self.api.ass_add_font(self.library, font_path.name.encode(), data, len(data))
        # No platform fallback: the tested font must supply all glyphs.
        # 最后一个参数 0 关闭系统字体 provider，缺字不会被其它字体悄悄补上。
        self.api.ass_set_fonts(self.renderer, str(font_path).encode(), family.encode(), 0, None, 0)

    def images(self, script, width, height, time_ms=0):
        """在指定时刻栅格化 ASS，返回各墨迹图层。

        输入：
        - script：完整 ASS 文本。
        - width / height：帧尺寸，像素。
        - time_ms：渲染时刻，单位毫秒（libass API 使用毫秒，不是厘秒）。
        输出：列表，元素为 `(dst_x, dst_y, bitmap, color)`。bitmap 是
        `uint8` 的二维 numpy 数组，非零表示有墨迹。
        失败：libass 无法解析脚本时抛 `EngineError("LAYOUT_FAILED", ...)`。
        """
        self.api.ass_set_frame_size(self.renderer, width, height)
        self.api.ass_set_storage_size(self.renderer, width, height)
        data = script.encode("utf-8")
        track = self.api.ass_read_memory(self.library, data, len(data), None)
        if not track:
            raise EngineError("LAYOUT_FAILED", "libass could not parse generated script")
        try:
            pointer = self.api.ass_render_frame(self.renderer, track, time_ms, None)
            result = []
            while pointer:
                image = pointer.contents
                if image.w and image.h:
                    # Last row need only contain w bytes, not a complete stride.
                    # bitmap 按 stride 对齐；最后一行只需 w 字节，因此拷贝长度
                    # 为 stride*(h-1)+w，再逐行裁到实际宽度。
                    raw = C.string_at(image.bitmap, image.stride * (image.h - 1) + image.w)
                    bitmap = np.zeros((image.h, image.w), dtype=np.uint8)
                    for row in range(image.h):
                        bitmap[row] = np.frombuffer(raw[row * image.stride:row * image.stride + image.w], dtype=np.uint8)
                    result.append((image.dst_x, image.dst_y, bitmap, image.color))
                pointer = image.next
            return result
        finally:
            self.api.ass_free_track(track)

    @lru_cache(maxsize=4096)
    def measure(self, text, size, outline):
        """用 libass 测量一段文字的墨迹盒（含描边）。

        输入：
        - text：待测文本。
        - size：字号像素。
        - outline：描边像素。
        输出：`(dx, dy, width, height)`，单位像素。`dx`/`dy` 是墨迹左上角
        相对 `\\pos(32, 32)` 的偏移；width/height 是墨迹外接矩形。无墨迹时
        返回占位宽度 `size * 0.35`。
        失败：墨迹碰到测量画布边缘（右 ≥ 4090 或下 ≥ 506）时抛
        `EngineError("LAYOUT_OVERFLOW", ...)`；文本非法时由 `escaped` 抛出。
        """
        script = header(4096, 512, self.family, size, outline) + event(text, 32, 32, size)
        images = self.images(script, 4096, 512)
        bounds = []
        for x, y, pixels, _ in images:
            ys, xs = np.where(pixels > 0)
            if len(xs): bounds.append((x + xs.min(), y + ys.min(), x + xs.max() + 1, y + ys.max() + 1))
        if not bounds:
            return (0, 0, size * 0.35, 0)
        left, top = min(b[0] for b in bounds), min(b[1] for b in bounds)
        right, bottom = max(b[2] for b in bounds), max(b[3] for b in bounds)
        if right >= 4090 or bottom >= 506:
            raise EngineError("LAYOUT_OVERFLOW", "Text exceeds measurement canvas")
        return (float(left - 32), float(top - 32), float(right - left), float(bottom - top))

    def close(self):
        """释放 libass renderer 与 library。可重复调用。

        输入：无。
        输出：无。
        失败：无。
        """
        if self.renderer:
            self.api.ass_renderer_done(self.renderer); self.renderer = None
        if self.library:
            self.api.ass_library_done(self.library); self.library = None

    def __enter__(self):
        """进入 with-block 时返回自身。"""
        return self

    def __exit__(self, *_):
        """离开 with-block 时关闭 libass。`*_` 忽略异常类型等参数。"""
        self.close()
