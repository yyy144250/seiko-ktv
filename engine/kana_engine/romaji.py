"""把平假名/片假名读音转成 Hepburn 罗马字，供导出罗马字行。

Electron 经 `scripts/export_review.py` 间接调用。汉字本身不转换，调用方
应先提供 readings。
"""

DIGRAPHS = {
    "きゃ": "kya", "きゅ": "kyu", "きょ": "kyo", "しゃ": "sha", "しゅ": "shu", "しょ": "sho",
    "ちゃ": "cha", "ちゅ": "chu", "ちょ": "cho", "にゃ": "nya", "にゅ": "nyu", "にょ": "nyo",
    "ひゃ": "hya", "ひゅ": "hyu", "ひょ": "hyo", "みゃ": "mya", "みゅ": "myu", "みょ": "myo",
    "りゃ": "rya", "りゅ": "ryu", "りょ": "ryo", "ぎゃ": "gya", "ぎゅ": "gyu", "ぎょ": "gyo",
    "じゃ": "ja", "じゅ": "ju", "じょ": "jo", "びゃ": "bya", "びゅ": "byu", "びょ": "byo",
    "ぴゃ": "pya", "ぴゅ": "pyu", "ぴょ": "pyo", "てぃ": "ti", "でぃ": "di", "とぅ": "tu",
    "どぅ": "du", "ふぁ": "fa", "ふぃ": "fi", "ふぇ": "fe", "ふぉ": "fo", "うぃ": "wi",
    "うぇ": "we", "うぉ": "wo", "ゔぁ": "va", "ゔぃ": "vi", "ゔぇ": "ve", "ゔぉ": "vo",
    "しぇ": "she", "ちぇ": "che", "じぇ": "je",
}
MONO = {
    "あ": "a", "い": "i", "う": "u", "え": "e", "お": "o", "か": "ka", "き": "ki", "く": "ku",
    "け": "ke", "こ": "ko", "さ": "sa", "し": "shi", "す": "su", "せ": "se", "そ": "so",
    "た": "ta", "ち": "chi", "つ": "tsu", "て": "te", "と": "to", "な": "na", "に": "ni",
    "ぬ": "nu", "ね": "ne", "の": "no", "は": "ha", "ひ": "hi", "ふ": "fu", "へ": "he",
    "ほ": "ho", "ま": "ma", "み": "mi", "む": "mu", "め": "me", "も": "mo", "や": "ya",
    "ゆ": "yu", "よ": "yo", "ら": "ra", "り": "ri", "る": "ru", "れ": "re", "ろ": "ro",
    "わ": "wa", "ゐ": "i", "ゑ": "e", "を": "o", "ん": "n", "が": "ga", "ぎ": "gi",
    "ぐ": "gu", "げ": "ge", "ご": "go", "ざ": "za", "じ": "ji", "ず": "zu", "ぜ": "ze",
    "ぞ": "zo", "だ": "da", "ぢ": "ji", "づ": "zu", "で": "de", "ど": "do", "ば": "ba",
    "び": "bi", "ぶ": "bu", "べ": "be", "ぼ": "bo", "ぱ": "pa", "ぴ": "pi", "ぷ": "pu",
    "ぺ": "pe", "ぽ": "po", "ゔ": "vu", "ぁ": "a", "ぃ": "i", "ぅ": "u", "ぇ": "e",
    "ぉ": "o", "ゃ": "ya", "ゅ": "yu", "ょ": "yo", "ゎ": "wa",
}


def _hiragana(text):
    chars = []
    for ch in text:
        code = ord(ch)
        chars.append(chr(code - 0x60) if 0x30A1 <= code <= 0x30F6 else ch)
    return "".join(chars)


def kana_to_romaji(text):
    """一段假名转罗马字。无法识别的字符原样保留。"""
    source = _hiragana(text or "")
    out, i, geminate = [], 0, False
    while i < len(source):
        two, one = source[i:i + 2], source[i]
        if one == "っ":
            geminate = True
            i += 1
            continue
        if one == "ー":
            if out and out[-1][-1:] in "aiueo":
                out.append(out[-1][-1])
            i += 1
            continue
        piece = DIGRAPHS.get(two) or MONO.get(one) or one
        consumed = 2 if two in DIGRAPHS else 1
        if geminate and piece[:1] in "bcdfghjklmpqrstvwxyz":
            piece = piece[0] + piece
        geminate = False
        if piece == "n":
            nxt = source[i + 1:i + 2]
            next_roma = DIGRAPHS.get(source[i + 1:i + 3]) or MONO.get(nxt) or ""
            if next_roma[:1] in "bmp":
                piece = "m"
            elif next_roma[:1] in "aiueoy" or nxt in "やゆよ":
                piece = "n'"
        out.append(piece)
        i += consumed
    return "".join(out)


def line_romaji(line):
    """用 readings 拼一行罗马字。line 可含可选 romaji 覆盖。"""
    override = (line.get("romaji") or "").strip()
    if override:
        return override
    chars = list(line.get("surface") or "")
    readings = sorted(line.get("readings") or [], key=lambda item: item["start"])
    cursor, parts = 0, []
    for reading in readings:
        if reading["start"] > cursor:
            parts.append(kana_to_romaji("".join(chars[cursor:reading["start"]])))
        parts.append(kana_to_romaji(reading["reading"]))
        cursor = reading["end"]
    if cursor < len(chars):
        parts.append(kana_to_romaji("".join(chars[cursor:])))
    return " ".join(part for part in parts if part).strip()
