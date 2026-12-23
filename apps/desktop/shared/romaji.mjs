/**
 * 把平假名/片假名读音转成 Hepburn 罗马字。汉字本身不转换，需先有 readings。
 * 预览和 SRT 导出共用；不调用 window.kana。
 */

const DIGRAPHS = {
  きゃ:'kya',きゅ:'kyu',きょ:'kyo',しゃ:'sha',しゅ:'shu',しょ:'sho',ちゃ:'cha',ちゅ:'chu',ちょ:'cho',
  にゃ:'nya',にゅ:'nyu',にょ:'nyo',ひゃ:'hya',ひゅ:'hyu',ひょ:'hyo',みゃ:'mya',みゅ:'myu',みょ:'myo',
  りゃ:'rya',りゅ:'ryu',りょ:'ryo',ぎゃ:'gya',ぎゅ:'gyu',ぎょ:'gyo',じゃ:'ja',じゅ:'ju',じょ:'jo',
  びゃ:'bya',びゅ:'byu',びょ:'byo',ぴゃ:'pya',ぴゅ:'pyu',ぴょ:'pyo',
  てぃ:'ti',でぃ:'di',とぅ:'tu',どぅ:'du',ふぁ:'fa',ふぃ:'fi',ふぇ:'fe',ふぉ:'fo',
  うぃ:'wi',うぇ:'we',うぉ:'wo',ゔぁ:'va',ゔぃ:'vi',ゔぇ:'ve',ゔぉ:'vo',
  しぇ:'she',ちぇ:'che',じぇ:'je',
};
const MONO = {
  あ:'a',い:'i',う:'u',え:'e',お:'o',か:'ka',き:'ki',く:'ku',け:'ke',こ:'ko',
  さ:'sa',し:'shi',す:'su',せ:'se',そ:'so',た:'ta',ち:'chi',つ:'tsu',て:'te',と:'to',
  な:'na',に:'ni',ぬ:'nu',ね:'ne',の:'no',は:'ha',ひ:'hi',ふ:'fu',へ:'he',ほ:'ho',
  ま:'ma',み:'mi',む:'mu',め:'me',も:'mo',や:'ya',ゆ:'yu',よ:'yo',
  ら:'ra',り:'ri',る:'ru',れ:'re',ろ:'ro',わ:'wa',ゐ:'i',ゑ:'e',を:'o',ん:'n',
  が:'ga',ぎ:'gi',ぐ:'gu',げ:'ge',ご:'go',ざ:'za',じ:'ji',ず:'zu',ぜ:'ze',ぞ:'zo',
  だ:'da',ぢ:'ji',づ:'zu',で:'de',ど:'do',ば:'ba',び:'bi',ぶ:'bu',べ:'be',ぼ:'bo',
  ぱ:'pa',ぴ:'pi',ぷ:'pu',ぺ:'pe',ぽ:'po',ゔ:'vu',
  ぁ:'a',ぃ:'i',ぅ:'u',ぇ:'e',ぉ:'o',ゃ:'ya',ゅ:'yu',ょ:'yo',ゎ:'wa',
};

function toHiragana(text) {
  return Array.from(text, ch => {
    const code = ch.codePointAt(0);
    if (code >= 0x30A1 && code <= 0x30F6) return String.fromCodePoint(code - 0x60);
    return ch;
  }).join('');
}

/** 一段假名 → 罗马字。无法识别的字符原样保留。 */
export function kanaToRomaji(text) {
  const source = toHiragana(String(text || ''));
  let out = '', i = 0, geminate = false;
  while (i < source.length) {
    const two = source.slice(i, i + 2);
    const one = source[i];
    if (one === 'っ') { geminate = true; i += 1; continue; }
    if (one === 'ー') {
      const last = out.slice(-1);
      if ('aiueo'.includes(last)) out += last;
      i += 1; continue;
    }
    let piece = DIGRAPHS[two] || MONO[one] || one;
    const consumed = DIGRAPHS[two] ? 2 : 1;
    if (geminate && /^[bcdfghjklmpqrstvwxyz]/.test(piece)) piece = piece[0] + piece;
    geminate = false;
    if (piece === 'n') {
      const next = source[i + 1] || '';
      const nextRoma = DIGRAPHS[source.slice(i + 1, i + 3)] || MONO[next] || '';
      if (/^[bmp]/.test(nextRoma)) piece = 'm';
      else if (/^[aiueoy]/.test(nextRoma) || next === 'や' || next === 'ゆ' || next === 'よ') piece = "n'";
    }
    out += piece;
    i += consumed;
  }
  return out;
}

/**
 * 用一行的 readings 拼出罗马字。没有读音的假名直接转写，汉字保留原字。
 * readings 的 start/end 是码点下标。
 */
export function lineRomaji(line) {
  if (typeof line?.romaji === 'string' && line.romaji.trim()) return line.romaji.trim();
  const chars = Array.from(line?.surface || '');
  const readings = [...(line?.readings || [])].sort((a, b) => a.start - b.start);
  let cursor = 0, parts = [];
  for (const reading of readings) {
    if (reading.start > cursor) parts.push(kanaToRomaji(chars.slice(cursor, reading.start).join('')));
    parts.push(kanaToRomaji(reading.reading));
    cursor = reading.end;
  }
  if (cursor < chars.length) parts.push(kanaToRomaji(chars.slice(cursor).join('')));
  return parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}
