# 日语歌声的音拍对齐试验

**结论**　桌面源码版已将保守方案接入「精细音拍对齐」，默认沿用词级变色。测试曲中，SOFA 能改善重复段多数音拍的时间一致性，但少数位置明显退化。没有独立人工标注，不能据此推算准确率。

## 样本和测量方法

- macOS Apple Silicon，CPU 推理。使用一份本地项目已保存的 21 句、词时间、平假名和校验过的 44.1 kHz 分离人声。没有重跑听写、重新生成或修改原项目。仅检验给定读音如何落到声音上，不能用强制对齐成功来证明读音正确。
- 对每句分别向两端扩展 0、180 和 400 ms。按模型输出合并辅音与元音，保留促音、拨音、长音，拗音合为一拍。三个窗口返回完整的 317 个音拍，68 个起点在裁剪间相差超过 100 ms。180 ms 窗口中有 13 个音拍不足 30 ms。第 10 句首拍超过 9 秒，须重点复听。
- 基线使用当前开发版的词时间和注音组变色窗口。一个注音组内按假名长度估算扫过每拍的时刻。SOFA 原始结果取 180 ms 窗口。保守方案保持句界，取三个窗口起点的中位数，剔除起点差超过 100 ms、时长不在 30–3000 ms 内、与原起点相差超过 600 ms 或发生边界冲突的候选。在 217 个采用的起点之间按原节奏插值，可靠的结束点可保留停顿。这些阈值是实验参数。
- 按相同假名序列找到三组重复段。每句两端多取 500 ms 人声，提取 64 维对数梅尔谱，以 10 ms 为步长，用动态时间规整（DTW）独立匹配两次演唱。把第一遍的各起点投影到第二遍，计算它与第二遍对应起点的绝对差值。每句跳过首拍，共 45 对。对齐时未使用 DTW 结果。保守方案是在查看这首曲子的初次结果后设计的，尚需独立样本验证。

| 方案 | 中位数 | P95 | 最大差值 | 超过 100 ms |
|---|---:|---:|---:|---:|
| 原有词时间 | 40 ms | 158 ms | 650 ms | 7 / 45 |
| SOFA 原始 | 12 ms | 274 ms | 445 ms | 7 / 45 |
| 保守方案 | 9 ms | 212 ms | 442 ms | 8 / 45 |

音色、和声及混响也会影响 DTW，重复段一致仍有可能两次都错。歌声中相连元音、拖音和特殊读法需要盲听标注。下一次应以多首未参与调参的人工参考曲测量起点误差、停顿误填和音拍遗漏，再评估是否适合默认开启。

## 桌面集成验收

在 macOS 上，使用同一项目副本从逐句校对页单独重算。21 句均获得音拍数据，317 拍中采用的 217 个稳定起点与试听实验一致。切换变色方式并保存后，正文、读音、句界、词时间和逐句确认状态保留。校对预览和导出布局中的 230 组正文曲线一致。另用合成的无声短视频导出 MP4 并抽帧，确认单个注音组内的两拍之间可以暂停变色。尚未用人工真值验证跨曲准确率。

桌面 worker 只需常规音频依赖和单独安装的模型，使用本地推理实现，见 [SOFA 许可](../../../resources/licenses/SOFA.txt)。以下复现步骤仅用于与原版 SOFA 比较。

## 复现方式

实验独立于应用运行时。使用 [SOFA v1.0.3](https://github.com/qiuqiao/SOFA/tree/v1.0.3) 和作者发布的 [akm_ja_v001](https://github.com/ariikamusic/SOFA_Models/releases/tag/akm_ja_v001)。仓库不附带模型、上游训练工程、歌词、人声和本地报告。模型压缩包中的说明只列出了作者和来源，分发前需确认授权。代码使用本次实测文件的 SHA-256 检查版本，并用 torch 的 weights_only 模式加载。

从仓库根目录运行。下例假设项目已具备本地音频与注音依赖，包括 torch、torchaudio、librosa、numba、einops、PyYAML、soundfile、scipy、fugashi 和 unidic-lite。额外依赖装入单独目录。仅把可信的固定版本源码加入 PYTHONPATH。

```sh
D="$PWD/.local/sofa-pilot"
mkdir -p "$D"
git clone --depth 1 --branch v1.0.3 https://github.com/qiuqiao/SOFA.git "$D/SOFA"
curl -fL https://github.com/ariikamusic/SOFA_Models/releases/download/akm_ja_v001/akm_ja_v001.zip -o "$D/akm_ja_v001.zip"
unzip -n "$D/akm_ja_v001.zip" -d "$D"
uv pip install --target "$D/deps" --no-deps lightning==2.6.6 pytorch-lightning==2.6.6 lightning-utilities torchmetrics matplotlib contourpy cycler fonttools kiwisolver pyparsing python-dateutil aiohttp aiohappyeyeballs aiosignal frozenlist multidict propcache yarl
```

已有本机实验目录可直接执行以下步骤。把项目路径换为有分离人声和已保存校对稿的 project.json，每次指定新的输出名。

```sh
D="$PWD/.local/sofa-pilot"
PYTHONPATH="$D/deps:$D/SOFA:$PWD/engine" NUMBA_CACHE_DIR="$D/numba" MPLCONFIGDIR="$D/mpl" MPLBACKEND=Agg OMP_NUM_THREADS=4 \
  .venv/bin/python scripts/evaluate_sofa.py /path/to/project.json \
  --checkpoint "$D/akm_ja_v001/model.ckpt" --output "$D/trial.json"
```

打开同名 HTML。在页面中播放分离人声，三行分别显示词时间、原始音拍与保守方案。表格支持跳到某一拍之前试听。音频通过相对路径引用，移动项目后需重建报告。JSON 含每拍的音素、各轮时间、回退原因和重复段差值。保留本机使用。

模型内置的梅尔频谱上限为 32 kHz，超过 44.1 kHz 采样的奈奎斯特频率，librosa 会提示部分频带为空。试验使用模型自带配置，未另改训练时的特征参数。未验证 Windows、离线安装包或其他模型检查点。
