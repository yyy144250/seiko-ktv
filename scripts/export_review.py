"""Freeze a desktop review into a validated project and export with libass.

命令：`python scripts/export_review.py <snapshot.json> <destination> [--check-only] [--layout-out <layout.json>]`
打包后：`seiko-worker export_review.py ...`

调用方：Electron 导出（`main.mjs`）把当前校对快照冻成项目并导出视频。
`--check-only` 只校验布局、不启动编码器。开发者也可以对一份 snapshot 做导出。

输入：snapshot JSON（视频路径与哈希、review 行、可选伴奏路径与哈希）；目标视频路径。
输出：在本次独立快照目录写 `project.json`（重用快照时追加唯一后缀）；非 check-only 时写出目标视频（及引擎附带字幕）。
输出文件须使用新文件名，包括视频同名 ASS 和排版 JSON。
stdout 打印导出结果 JSON。失败时 stderr 最后一行是 `{"userError": "..."}`，
Electron 会把它展示给用户。

网络：不需要。使用本地 libass / ffmpeg 和打包字体。

Python 语法（本文件首次说明）：
- 嵌套函数 `asset` / `provenance`：定义在 `build_project` 内部，能直接改外层的 `project`。
- `getattr(error, 'code', '')`：异常对象可能没有 `code` 属性，没有则用默认空字符串。
- `except (EngineError, ValueError, OSError)`：捕获这三类异常，转成给 UI 的短错误。
"""
import argparse
import unicodedata
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from uuid import uuid4

from kana_engine.errors import EngineError
from kana_engine.project import digest, validate
from kana_engine.media import inspect_video, export_video, probe
from kana_engine.layout import build_layout, groups
from kana_engine.romaji import line_romaji
from kana_engine.runtime import resource_root
from kana_engine.timing import display_ranges


def even_frame(value, fallback):
    """自定义宽高收成 480–3840 的偶数像素。非法值退回 fallback。"""
    try:
        number = int(round(float(value)))
    except (TypeError, ValueError):
        return fallback
    number -= number % 2
    return min(3840, max(480, number))


def output_frame(style, timeline):
    """成片画面像素。跟随原视频时用检测宽高，否则用校对里选定的尺寸。"""
    mode = (style or {}).get('frame') or 'source'
    source = (timeline['displayWidth'], timeline['displayHeight'])
    presets = {
        '1920x1080': (1920, 1080), '1280x720': (1280, 720), '1080x1920': (1080, 1920),
        '1080x1080': (1080, 1080), '1440x1080': (1440, 1080),
    }
    if mode == 'custom':
        return even_frame(style.get('frameWidth'), source[0]), even_frame(style.get('frameHeight'), source[1])
    return presets.get(mode, source)


def review_style(review, timeline):
    """把校对样式收成工程 style 字段。跟随原视频时字号仍按视频高度相对 1080 缩放。"""
    style = review.get('style') or {}
    canvas_width, canvas_height = output_frame(style, timeline)
    source = (timeline['displayWidth'], timeline['displayHeight'])
    scale = (timeline['displayHeight'] if (canvas_width, canvas_height) == source else min(canvas_width, canvas_height)) / 1080
    font = float(style.get('fontSizePx') or 56)
    ruby = float(style.get('rubySizePx') or 26)
    margin = float(style.get('safeMarginYPx') or 72)
    position = style.get('position') if style.get('position') in ('top', 'middle', 'bottom') else 'bottom'
    def color(key, fallback):
        value = style.get(key) or fallback
        return value if isinstance(value, str) and len(value) == 9 and value.startswith('#') else fallback
    return dict(mode=review['mode'], layout=review.get('layout', 'single'), countdown=bool(review.get('countdown', False)),
                canvasWidth=canvas_width, canvasHeight=canvas_height, fontAssetId='font',
                fontSizePx=font * scale, rubySizePx=ruby * scale, rubyGapPx=8 * scale, lineGapPx=18 * scale,
                outlinePx=3 * scale, safeMarginXPx=96 * scale, safeMarginYPx=margin * scale, position=position,
                textColor=color('textColor', '#FFFFFFFF'), rubyColor=color('rubyColor', '#FFFFFFFF'),
                outlineColor=color('outlineColor', '#000000FF'))


def review_overlays(review):
    """按校对开关收集罗马字、译文、合唱，供 layout 画在主字幕旁。"""
    overlays = {}
    for line in review['lines']:
        item = {}
        if review.get('showRomaji'):
            text = line_romaji(line)
            if text:
                item['romaji'] = text
        if review.get('showTranslation') and (line.get('translation') or '').strip():
            item['translation'] = line['translation'].strip()
        if review.get('showChorus') and (line.get('chorus') or '').strip():
            item['chorus'] = line['chorus'].strip()
        if item:
            overlays[line['id']] = item
    return overlays


def review_fill_moras(review):
    """Accept derived curves only for their original text, readings and time range."""
    result = {}
    if review.get("moraEnabled") is False:
        return result
    for line in review["lines"]:
        data = line.get("mora")
        if not isinstance(data, dict):
            continue
        try:
            expected = [line["surface"], [[r["start"], r["end"], r["reading"]] for r in line["readings"]],
                        line["startUs"], line["endUs"]]
            if json.loads(data["key"]) != expected:
                continue
            curves = data["directCurves" if review.get("moraMode") == "direct" else "curves"]
            units = groups(line, "ruby")
            if not isinstance(curves, list) or len(curves) != len(units):
                continue
            count, stable = data["count"], data["stable"]
            minimum = 0 if review.get("moraMode") == "direct" else 1
            if (type(count) is not int or not 1 <= count <= 256 or type(stable) is not int or
                    not minimum <= stable <= count or not count <= sum(map(len, curves)) <= count*2):
                continue
            prev = (line["startUs"]+5000)//10000
            limit = (line["endUs"]+5000)//10000
            for curve, (text, _) in zip(curves, units):
                if not isinstance(curve, list) or (not curve and any(
                        not ch.isspace() and not unicodedata.category(ch).startswith("P") for ch in text)):
                    raise ValueError
                for start, end, weight in curve:
                    if (not all(type(v) is int for v in (start, end, weight)) or
                            not prev <= start < end <= limit or weight not in (1, 2)):
                        raise ValueError
                    prev = end
            result[line["id"]] = curves
        except (KeyError, TypeError, ValueError):
            continue
    return result


def review_fill_words(review):
    """收集仍与正文对应的逐词时间。交由排版引擎匹配，无法匹配时按读音估算。"""
    words = {}
    for line in review['lines']:
        items = line.get('words')
        if items:
            words[line['id']] = items
    return words


def build_project(snapshot, directory):
    video, review = snapshot['video'], snapshot['review']
    source = Path(video['path'])
    if digest(source) != video['metadata']['sha256']:
        raise EngineError('ASSET_CHANGED', '原视频已变化，请重新检测素材')
    timeline, _ = inspect_video(source)
    root=resource_root()
    project=json.loads((root/'docs/contracts/examples/project.json').read_text(encoding='utf-8'))
    now=datetime.now(timezone.utc).isoformat()
    project.update(id='review-'+review['generationId'],name=snapshot.get('title') or source.stem,revision=review['revision'],
                   createdAt=now,updatedAt=now,media=timeline,assets=[],lines=[],cues=[])
    def asset(identity, role, path, duration, origin):
        path=Path(path)
        project['assets'].append({'id':identity,'role':role,'origin':origin,'location':{'kind':'external','path':str(path.resolve())},
          'sha256':digest(path),'byteSize':path.stat().st_size,'durationUs':duration,'timelineOffsetUs':0,'artifactId':None})
    asset('video','source-video',source,timeline['durationUs'],'user')
    asset('font','font',root/'resources/fonts/NotoSansCJKjp-Regular.otf',None,'bundled')
    asset('review-source','lyric-source',directory/'snapshot.json',None,'generated')
    project['exportPreferences']['audioAssetId']='video'
    if review['audio']=='instrumental':
        audio=Path(snapshot['instrumental'])
        if digest(audio)!=snapshot['instrumentalSha256']: raise EngineError('ASSET_CHANGED','伴奏文件已变化，请重新生成')
        duration=round(float(probe(audio)['format']['duration'])*1e6)
        if abs(duration-timeline['durationUs'])>50000:raise EngineError('ASSET_CHANGED','伴奏与视频时长不一致')
        asset('instrumental','instrumental',audio,duration,'generated')
        project['exportPreferences']['audioAssetId']='instrumental'
    layout=review.get('layout','single')
    if layout not in ('single','pair'):
        raise EngineError('INPUT_INVALID','字幕排列无效')
    project['style'].update(review_style(review, timeline))
    original={line['id']:line for line in snapshot['generation']['lines']}
    # Older frozen export snapshots predate lead-in and retain their zero shift.
    # New or migrated reviews always freeze an explicit leadInMs value.
    display = display_ranges(review['lines'], review.get('leadInMs', 0))
    def provenance(kind, modified):
        return {'kind':kind,'assetId':'review-source','url':None,'providerVersion':'seiko-review-1','modifiedByUser':modified}
    for i,line in enumerate(review['lines']):
        source_ids=line.get('sourceIds', [line['id']])
        if not source_ids or any(identity not in original for identity in source_ids):
            raise EngineError('INPUT_INVALID', '校对歌词来源已失效')
        prior=original.get(line['id'], {})
        confirmed=line['confirmed']
        edited=line['surface']!=prior.get('surface') or len(source_ids)!=1
        readings=[]
        for j,r in enumerate(line['readings']):
            match = next((old for old in prior.get('readings', [])
                          if all(old.get(k) == r[k] for k in ('start', 'end', 'reading'))), None)
            manual = edited or match is None
            kind = 'manual' if manual else 'asr' if match.get('provider') == 'audio-kana' else 'dictionary'
            readings.append({'id':f'reading-{i}-{j}',**r,'source':provenance(kind,manual),'confirmed':confirmed,'locked':confirmed})
        project['lines'].append({'id':line['id'],'order':i,'surface':line['surface'],'paragraphBreakBefore':line['paragraphBreakBefore'],
          'pairWithNext':i+1<len(review['lines']) and line.get('pairWithNext', True) is not False,
          'readings':readings,'status':'reviewed' if confirmed else 'draft','issues':[] if confirmed else ['review-required'],
          'source':provenance('manual' if edited else 'file',edited)})
        manual_time=display[i]['startUs'] != line['startUs'] or any(line[k]!=prior.get('timing',{}).get(k) for k in ('startUs','endUs'))
        project['cues'].append({'id':f'cue-{i}','lineId':line['id'],'startUs':display[i]['startUs'],'endUs':display[i]['endUs'],
          'source':provenance('manual' if manual_time else 'alignment',manual_time),'confirmed':confirmed,'locked':confirmed,
          'issues':[] if confirmed else ['review-required'],'providerScore':None})
    validate(project,for_export=True)
    return project


def write_new(path, text):
    try:
        with path.open('x', encoding='utf-8') as stream:
            stream.write(text)
    except FileExistsError as error:
        raise EngineError('OUTPUT_EXISTS', f'已有同名文件：{path.name}') from error


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('snapshot',type=Path)
    parser.add_argument('destination',type=Path)
    parser.add_argument('--check-only',action='store_true')
    parser.add_argument('--layout-out',type=Path)
    args=parser.parse_args()
    snapshot = json.loads(args.snapshot.read_text(encoding="utf-8"))
    project = build_project(snapshot, args.snapshot.parent)
    review = snapshot['review']
    karaoke = review.get('karaoke') is not False
    starts = {line['id']: line['startUs'] for line in review['lines']}
    fill_words = review_fill_words(review) if karaoke else None
    overlays = review_overlays(review)
    # Frozen snapshots from before the hold setting retain their original ends.
    layout_options = dict(vocal_starts=starts, fill_words=fill_words, overlays=overlays,
                          fill_moras=review_fill_moras(review) if karaoke else None,
                          karaoke=karaoke, hold_ms=review.get('holdMs', 0),
                          fill_lead_ms=review.get('fillLeadMs', 0))
    project_path=args.snapshot.parent/'project.json'
    if project_path.is_symlink() or project_path.exists():
        project_path = project_path.with_name(f'project-{uuid4().hex}.json')
    write_new(project_path, json.dumps(project,ensure_ascii=False,indent=2))
    if args.check_only or args.layout_out:
        layout, ass, _ = build_layout(project_path, **layout_options)
    if args.layout_out:
        write_new(args.layout_out, json.dumps(layout, ensure_ascii=False, indent=2))
        write_new(args.layout_out.with_suffix('.ass'), ass)
    if not args.check_only:
        result=export_video(project_path,args.destination,**layout_options)
    else: result={'layoutValid':True,'lines':len(project['lines']),'layout':layout}
    print(json.dumps(result))


if __name__=='__main__':
    try: main()
    except (EngineError,ValueError,OSError) as error:
        # A structured, bounded user-facing diagnostic without traceback/credentials.
        message={'LAYOUT_OVERFLOW':'字幕在当前排列下放不下。可缩短该句、调整读音，或把过长的一句改成单独一行后重试',
                 'OUTPUT_EXISTS':'目标视频或字幕文件已存在，请选择新文件名'}.get(getattr(error,'code',''),str(error))
        print(json.dumps({'userError':message[:400]},ensure_ascii=False),file=sys.stderr)
        sys.exit(1)
