"""Measure text using the same libass rasterizer that burns the final subtitles.

S0 uses rendered ink bounds (including outlines), not estimated character widths.
The intentionally conservative layout leaves explicit inter-group spacing.
"""
import ctypes as C
from functools import lru_cache

import numpy as np

from .errors import EngineError
from .runtime import libass_path


class Image(C.Structure):
    pass


Image._fields_ = [
    ("w", C.c_int), ("h", C.c_int), ("stride", C.c_int), ("bitmap", C.POINTER(C.c_ubyte)),
    ("color", C.c_uint32), ("dst_x", C.c_int), ("dst_y", C.c_int),
    ("next", C.POINTER(Image)), ("type", C.c_int),
]


def escaped(text):
    # libass reliably supports escaped braces. Backslash could form \N/\h;
    # rejecting it preserves the exact text instead of silently substituting.
    if "\\" in text or any(ord(c) < 32 for c in text):
        raise EngineError("TEXT_UNSUPPORTED", "Backslashes/control characters require explicit editing before ASS export")
    return text.replace("{", r"\{").replace("}", r"\}")


def color(value):
    r, g, b, a = [int(value[i:i+2], 16) for i in (1, 3, 5, 7)]
    return f"&H{255-a:02X}{b:02X}{g:02X}{r:02X}"


def header(width, height, family, size=36, outline=2, primary="#FFFFFFFF", stroke="#000000FF"):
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
    seconds, fraction = divmod(cs, 100)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours}:{minutes:02}:{seconds:02}.{fraction:02}"


def event(text, x, y, size, start=0, end=100, primary=None, fill_cs=None):
    override = f"\\an7\\pos({x:.3f},{y:.3f})\\fs{size:.3f}"
    if primary:
        rgba = color(primary)
        override += f"\\1c&H{rgba[4:]}&\\1a&H{rgba[2:4]}&"
    if fill_cs is not None:
        # The unsung secondary colour matches the static event before this run.
        override += f"\\2c&H{rgba[4:]}&\\2a&H{rgba[2:4]}&\\1c&H50D9FF&\\kf{fill_cs}"
    return f"Dialogue: 0,{timestamp(start)},{timestamp(end)},Default,,0,0,0,,{{{override}}}{escaped(text)}\n"


def circle_path(radius):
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
    rgba = color(primary)
    stroke = color(outline)
    override = (
        f"\\an7\\pos({x:.3f},{y:.3f})\\p1\\bord{border:.3f}"
        f"\\1c&H{rgba[4:]}&\\1a&H{rgba[2:4]}&\\3c&H{stroke[4:]}&\\3a&H{stroke[2:4]}&"
    )
    return f"Dialogue: 1,{timestamp(start)},{timestamp(end)},Default,,0,0,0,,{{{override}}}{path}\n"


class AssRenderer:
    def __init__(self, font_path, family="Noto Sans CJK JP"):
        library = libass_path()
        if not library:
            raise EngineError("RUNTIME_MISSING", "libass not found; set KANA_LIBASS")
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
        self.api.ass_set_fonts(self.renderer, str(font_path).encode(), family.encode(), 0, None, 0)

    def images(self, script, width, height, time_ms=0):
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
        if self.renderer:
            self.api.ass_renderer_done(self.renderer); self.renderer = None
        if self.library:
            self.api.ass_library_done(self.library); self.library = None

    def __enter__(self): return self

    def __exit__(self, *_): self.close()
