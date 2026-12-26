"""List or explicitly install the allowlisted local processing models.

命令：`python scripts/manage_models.py list`
      `python scripts/manage_models.py install --model <id>`
打包后：`seiko-worker manage_models.py ...`

调用方：Electron 模型面板（`main.mjs` 的 `models:list` / 安装）。
开发者也可以在终端列出或安装允许名单内的模型。

输入：动作 `list` 或 `install`；install 时 `--model` 必须是公开 ASR、SOFA 或分离模型 ID。
模型根目录：`$KANA_MODEL_DIR`，否则 `.local/models`。
输出：stdout JSON，含每个模型的 id/安装状态，以及目录总字节数。

网络：`list` 不需要。`install` 需要，用于下载权重和分离模型元数据。
Electron 仅在 install 时把 `allowNetwork` 设为 true（从而 `HF_HUB_OFFLINE=0`）。

allowlist 在这里指「只能安装目录里登记过的模型」，不能把任意 Hugging Face 仓库名传进来。

Python 语法（本文件首次说明）：
- `choices=['list','install']`：参数只能是这两个字符串之一。
- `rglob('*')`：递归列出目录下所有路径。
- `sum(... for p in ...)`：生成器表达式，边遍历边累加，不必先做成列表。
"""
import argparse
import json
import os
from pathlib import Path

from kana_engine import sofa_model
from kana_engine.asr import model_installed, resolve_model_path
from kana_engine.models import SEPARATOR_MODEL, public_asr_models, resolve_asr_model, separator_model_installed

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['list','install'])
    parser.add_argument('--model')
    args=parser.parse_args()
    root=Path(os.environ.get('KANA_MODEL_DIR','.local/models')).resolve()
    asr_cache=root/'asr'
    requested = None
    if args.action=='install':
        if args.model==sofa_model.MODEL:
            requested = sofa_model.MODEL
            sofa_model.install(root)
        elif args.model==SEPARATOR_MODEL:
            requested = SEPARATOR_MODEL
            from audio_separator.separator import Separator
            root.joinpath('separator').mkdir(parents=True,exist_ok=True)
            Separator(model_file_dir=str(root/'separator')).load_model(SEPARATOR_MODEL)
        else:
            requested = resolve_asr_model(args.model)['id']
            resolve_model_path(args.model, asr_cache, download=True)
    models=[]
    for model in public_asr_models():
        models.append({**model,'installed':model_installed(model['id'], asr_cache)})
    models.append({'id':SEPARATOR_MODEL,'name':'本地人声分离','installed':separator_model_installed(root/'separator'),'kind':'separator'})
    models.append({'id':sofa_model.MODEL,'name':'SOFA 日语歌声 · 精细音拍（约 378 MB）',
                   'installed':sofa_model.installed(root),'kind':'mora'})
    if requested and not any(model['id'] == requested and model['installed'] for model in models):
        raise ValueError('下载后模型文件仍不完整，请检查缓存或重试')
    print(json.dumps({'models':models,'bytes':sum(p.stat().st_size for p in root.rglob('*') if p.is_file() and not p.is_symlink())}))

if __name__=='__main__':main()
