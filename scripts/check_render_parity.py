"""Compare the actual libass bounding masks with FFmpeg's exported pixels.

命令：`python scripts/check_render_parity.py <subtitles.ass> <layout.json>`

调用方：开发者做渲染一致性验收。Electron 与打包流水线都不调用本脚本。

输入：ASS 字幕文件，以及含 width/height/cues 的 layout JSON。
输出：stdout JSON 数组，每条 cue 含采样时刻、文字掩码 IoU、直接渲染与 FFmpeg 导出的外接矩形。
任一 cue 的 IoU 低于 0.98 则断言失败。

网络：不需要。一侧用引擎的 `AssRenderer` 直接栅格化，另一侧让 ffmpeg 的 `ass` 滤镜烧字幕，
再比较「有字的像素」是否重合。IoU 是交并比：重叠面积 / 并集面积，1 表示完全一致。

Python 语法（本文件首次说明）：
- `with A() as a, B() as b:`：同时进入两个上下文管理器，离开时自动释放渲染器和临时目录。
- `tempfile.TemporaryDirectory()`：创建临时目录，`with` 结束时删除。
- `bitmap.astype(float)/255`：把 0–255 的掩码变成 0–1 的透明度。
- `rgba>>24`：按位右移取出颜色通道（libass 把 RGBA 打包在一个整数里）。
"""
import argparse
import json
import tempfile
from pathlib import Path

import numpy as np

from kana_engine.ass import AssRenderer
from kana_engine.runtime import executable, resource_root, run


def main():
    parser=argparse.ArgumentParser();parser.add_argument("ass");parser.add_argument("layout")
    args=parser.parse_args()
    script=Path(args.ass).read_text();layout=json.loads(Path(args.layout).read_text())
    width,height=layout["width"],layout["height"]
    font=resource_root()/"resources/fonts/NotoSansCJKjp-Regular.otf"
    reports=[]
    with AssRenderer(font) as renderer, tempfile.TemporaryDirectory() as temp:
        temp=Path(temp);(temp/"subtitles.ass").write_text(script)
        (temp/"fonts").mkdir();(temp/"fonts"/font.name).write_bytes(font.read_bytes())
        for cue in layout["cues"]:
            ms=(cue["startUs"]+cue["endUs"])//2000
            canvas=np.zeros((height,width,3),dtype=np.float64)
            for x,y,bitmap,rgba in renderer.images(script,width,height,ms):
                h,w=bitmap.shape
                alpha=(bitmap.astype(float)/255)*(1-(rgba&255)/255)
                tint=np.array([(rgba>>24)&255,(rgba>>16)&255,(rgba>>8)&255])
                canvas[y:y+h,x:x+w]=canvas[y:y+h,x:x+w]*(1-alpha[:,:,None])+tint*alpha[:,:,None]
            raw=run([executable("ffmpeg"),"-v","error","-f","lavfi","-i",f"color=black:s={width}x{height}:r=1:d=1", "-vf",f"setpts=PTS+{ms/1000}/TB,ass=subtitles.ass:fontsdir=fonts,format=rgb24","-frames:v","1","-f","rawvideo","-"],cwd=temp)
            exported=np.frombuffer(raw,dtype=np.uint8).reshape(height,width,3)
            a=np.max(canvas,axis=2)>100;b=np.max(exported,axis=2)>100
            union=int(np.count_nonzero(a|b));inter=int(np.count_nonzero(a&b))
            iou=inter/union if union else 1
            if iou<.98:raise AssertionError(f"Renderer mask mismatch: {cue['id']} {iou}")
            def bounds(mask):
                yy,xx=np.where(mask);return [int(xx.min()),int(yy.min()),int(xx.max()+1),int(yy.max()+1)]
            reports.append({"cue":cue["id"],"timeMs":ms,"textMaskIoU":iou,"directBounds":bounds(a),"ffmpegBounds":bounds(b)})
    print(json.dumps(reports,indent=2))


if __name__=="__main__":main()
