"""List or explicitly install the allowlisted local processing models."""
import argparse
import json
import os
from pathlib import Path

from kana_engine.asr import model_installed, resolve_model_path
from kana_engine.models import SEPARATOR_MODEL, public_asr_models, resolve_asr_model

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['list','install'])
    parser.add_argument('--model')
    args=parser.parse_args()
    root=Path(os.environ.get('KANA_MODEL_DIR','.local/models')).resolve()
    asr_cache=root/'asr'
    if args.action=='install':
        if args.model==SEPARATOR_MODEL:
            from audio_separator.separator import Separator
            root.joinpath('separator').mkdir(parents=True,exist_ok=True)
            Separator(model_file_dir=str(root/'separator')).load_model(SEPARATOR_MODEL)
        else:
            resolve_asr_model(args.model)
            resolve_model_path(args.model, asr_cache, download=True)
    models=[]
    for model in public_asr_models():
        models.append({**model,'installed':model_installed(model['id'], asr_cache)})
    models.append({'id':SEPARATOR_MODEL,'name':'本地人声分离','installed':all((root/'separator'/name).is_file() for name in (SEPARATOR_MODEL,'mdx_model_data.json','vr_model_data.json','download_checks.json')),'kind':'separator'})
    print(json.dumps({'models':models,'bytes':sum(p.stat().st_size for p in root.rglob('*') if p.is_file() and not p.is_symlink())}))

if __name__=='__main__':main()
