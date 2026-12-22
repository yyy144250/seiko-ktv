"""Local source-separation spike. Downloads only model metadata/weights.

命令：`python scripts/separate_local.py <audio> <output_dir> [--models DIR] [--model NAME] [--local-only]`
打包后：`seiko-worker separate_local.py ...`

调用方：
- Electron 生成流程在用户选择「分离伴奏」时调用，并固定带 `--local-only`。
- 开发者做分离实验时可不加 `--local-only`，允许库按需拉取模型元数据/权重。

输入：音频文件；输出目录必须尚不存在。模型目录默认
`$KANA_MODEL_DIR/separator` 或 `.local/models/separator`。
输出：`vocals.wav`、`instrumental.wav`、`report.json`；stdout 打印同一份 report。

网络：
- 默认（无 `--local-only`）：`audio-separator` 可能下载模型权重或元数据。
- `--local-only`：要求权重和元数据文件都已在本地；并替换 `socket` 的连接函数，
  任何联网尝试都会失败。桌面任务必须走这条路径，避免隐式下载。

Python 语法（本文件首次说明）：
- `os.environ.get('KANA_MODEL_DIR', default)`：读环境变量，没有则用默认值。
- `store_true`：命令行开关，出现即为 True。
- 函数内 `import`：把重依赖推迟到真正分离时再加载，加快 `--help` 和参数检查。
"""
import argparse
import json
import os
import time
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("audio")
    parser.add_argument("output")
    parser.add_argument("--models", default=str(Path(os.environ.get('KANA_MODEL_DIR','.local/models'))/'separator'))
    parser.add_argument("--model", default="UVR-MDX-NET-Inst_HQ_3.onnx")
    parser.add_argument("--local-only", action="store_true", help="Require installed model and metadata; forbid network access")
    args = parser.parse_args()
    if args.local_only:
        for name in (args.model, 'mdx_model_data.json', 'vr_model_data.json', 'download_checks.json'):
            if not (Path(args.models)/name).is_file():
                raise ValueError(f'Local separation model resource missing: {name}')
        # audio-separator may fetch metadata even with weights present. A desktop
        # task must fail rather than implicitly downloading anything.
        import socket
        def no_network(*_args, **_kwargs):
            raise RuntimeError('Local-only separation: network access is disabled')
        # 猴子补丁：替换标准库 socket 的连接入口。这是进程内生效，子进程若自己建连仍需另防。
        socket.socket.connect = no_network
        socket.create_connection = no_network
    output = Path(args.output).resolve(); output.mkdir(parents=True, exist_ok=False)
    # matplotlib / numba 会往用户目录写缓存；指到仓库 .local，避免污染家目录。
    os.environ.setdefault("MPLCONFIGDIR", str(Path(".local/matplotlib").resolve()))
    os.environ.setdefault("NUMBA_CACHE_DIR", str(Path(".local/numba").resolve()))
    from audio_separator.separator import Separator
    from kana_engine.project import digest
    import soundfile as sf
    import numpy as np
    import torch
    started=time.monotonic()
    separator = Separator(model_file_dir=str(Path(args.models).resolve()), output_dir=str(output), output_format="WAV", normalization_threshold=1.0, amplification_threshold=0.0, use_soundfile=True)
    separator.load_model(args.model)
    loaded=time.monotonic()
    files=separator.separate(str(Path(args.audio).resolve()), custom_output_names={"Vocals":"vocals", "Instrumental":"instrumental"})
    artifacts=[]
    for filename in files:
        path=Path(filename)
        if not path.is_absolute(): path=output/path
        data,sr=sf.read(path,always_2d=True)
        # 分离结果若含 NaN/Inf，后续对齐和导出都会坏掉，这里直接失败。
        if not np.isfinite(data).all(): raise ValueError("Non-finite stem")
        artifacts.append({"file":path.name,"sampleRate":sr,"samples":len(data),"channels":data.shape[1],"peak":float(np.max(abs(data))),"sha256":digest(path)})
    models={p.name:digest(p) for p in Path(args.models).glob('*') if p.is_file()}
    report={"model":args.model,"torch":torch.__version__,"loadSeconds":loaded-started,"separationSeconds":time.monotonic()-loaded,"artifacts":artifacts,"modelFiles":models,"inputSha256":digest(args.audio)}
    (output/"report.json").write_text(json.dumps(report,indent=2));print(json.dumps(report,indent=2))


if __name__=="__main__":main()
