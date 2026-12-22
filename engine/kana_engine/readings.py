"""Local dictionary proposals; never mutate accepted readings.

用本地词典为汉字提出假名读音候选。本模块只返回建议，不会改写用户已确认
的 readings。

Electron 通过 `python-runner.mjs` 启动 `scripts/generate_readings.py` 和
`scripts/refine_line.py`；`scripts/import_audio_lyrics.py` 与
`scripts/import_screen_lyrics.py` 在导入草稿时也会调用 `propose`。
`kana_engine.cli` 的 `readings` 子命令同样走这里。

给 Go/Node 读者的概念：
- `chr(ord(c)-0x60)`：片假名与平假名在 Unicode 中相差 0x60，用码点平移
  即可把カタカナ转成ひらがな。
- `from fugashi import Tagger`：延迟导入。fugashi 是 MeCab 的 Python
  包装，配合 unidic-lite 给出分词和词典读音。
- 返回的 `start` / `end` 是 Python 字符串下标（Unicode 码点索引），
  左闭右开，与工程 Schema 一致。
"""
import unicodedata

import regex


def hiragana(text):
    """把文本中的片假名转换成平假名，其它字符保持不变。

    输入：text，通常是 UniDic 给出的片假名读音。
    输出：平假名字符串。
    失败：无。
    """
    return "".join(chr(ord(c)-0x60) if "ァ" <= c <= "ヶ" else c for c in text)


def propose(surface):
    """为一行歌词表面文本提出汉字区间的平假名读音。

    输入：surface，必须已是 NFC 的歌词行。
    输出：候选列表。每项含 `start` / `end`（码点下标）、`reading`
    （平假名）、`confirmed: False`、`locked: False`、
    `provider: "fugashi-unidic-lite"`。不含汉字、或词典无读音的词会被跳过。
    只剥掉与读音完全相同的平假名前缀/后缀，不会给复合汉字发明逐字映射。
    失败：非 NFC 文本或分词无法映射回原文时抛 `ValueError`。
    """
    from fugashi import Tagger
    if unicodedata.normalize("NFC", surface) != surface:
        raise ValueError("NFC text required")
    result, position = [], 0
    for word in Tagger()(surface):
        start = surface.find(word.surface, position)
        if start < 0: raise ValueError("Tokenizer mapping failed")
        end = start + len(word.surface); position = end
        if not regex.search(r"\p{Han}", word.surface): continue
        kana = getattr(word.feature, "kana", None)
        if not kana or kana == "*": continue
        reading = hiragana(kana)
        base = word.surface
        # Remove only identical hiragana prefixes/suffixes; do not invent a
        # character-by-character mapping for compound kanji.
        # 例如「食べる」读「たべる」时，剥掉词尾「べる」，只给「食」标注「た」。
        while base and reading and base[0] == reading[0] and regex.fullmatch(r"\p{Hiragana}", base[0]):
            base = base[1:]; reading = reading[1:]; start += 1
        while base and reading and base[-1] == reading[-1] and regex.fullmatch(r"\p{Hiragana}", base[-1]):
            base = base[:-1]; reading = reading[:-1]; end -= 1
        if reading:
            result.append({"start": start, "end": end, "reading": reading, "confirmed": False, "locked": False, "provider": "fugashi-unidic-lite"})
    return result
