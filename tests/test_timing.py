# 覆盖：引擎侧字幕显示提前量（lead-in），以及非法对齐时间、非法设置值的拒绝。
# pytest 会自动收集以 test_ 开头的函数。@pytest.mark.parametrize 会把同一测试对多组输入各跑一遍。运行：在仓库根目录执行 .venv/bin/python -m pytest -q

import json
from pathlib import Path

import pytest

from kana_engine.timing import display_ranges


CASES = json.loads((Path(__file__).parent/'fixtures/subtitle-timing.json').read_text(encoding="utf-8"))


# 共享夹具里的每一组样例：显示区间要和预览一致，且计算过程不能改写输入的声学时间。
@pytest.mark.parametrize('case', CASES, ids=lambda case: case['name'])
def test_display_lead_in_matches_preview(case):
    before = json.dumps(case['lines'])
    assert display_ranges(case['lines'], case['leadInMs']) == case['expected']
    assert json.dumps(case['lines']) == before


# 提前量只影响显示，不能拿来修补零时长、负时间、重叠或 ASS 取整后会撞车的时间轴。
def test_lead_in_never_repairs_invalid_alignment():
    for lines in ([{'startUs':0,'endUs':0}], [{'startUs':-1,'endUs':100}],
                  [{'startUs':0,'endUs':2000000},{'startUs':1900000,'endUs':3000000}],
                  [{'startUs':1000,'endUs':2000},{'startUs':3000,'endUs':9000}]):
        with pytest.raises(ValueError):
            display_ranges(lines, 300)


# 提前量必须是范围内的整数毫秒；负数、过大、小数、布尔和字符串都要拒绝。
@pytest.mark.parametrize('value', [-1, 1501, 0.5, True, '300'])
def test_lead_in_setting_bounds(value):
    with pytest.raises(ValueError):
        display_ranges([], value)
