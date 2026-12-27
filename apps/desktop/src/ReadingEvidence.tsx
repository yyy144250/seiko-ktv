import type {ReadingChange} from './types';

const reasons: Record<string,string> = {
  supported:'多次评分支持候选，静音后优势减弱',
  original:'评分更支持原读音',
  disagreement:'不同模型或音轨的证据不够一致',
  'weak-audio':'静音对照或候选得分不足',
  'no-repeat':'有模型在单句复听时未能复现候选',
  'no-word-time':'缺少可靠的词时间，只能做整句对比',
  incomplete:'可用的模型或音轨不足，未完成交叉验证',
  homophone:'两种写法可同音，听音无法区分',
};
const votes = {original:'原读音', candidate:'候选', unclear:'未定位'};
const hints = {unidic:'UniDic 异读', supplement:'歌词补充表', confirmed:'本项目已确认的读音'};
const signed = (v:number) => (v>0?'+':'')+v.toFixed(2);

/** Older generation records contain no acoustic scores. */
export function ReadingEvidence({change}:{change:ReadingChange}) {
  if(!change.reason || !change.evidence)return null;
  const {evidence,reason} = change;
  const label = change.retain?'建议保留原读音':change.strong?'高可信候选':'需试听';
  const support = evidence.filter(e=>e.margin>0).length;
  return <details className="reading-evidence">
    <summary>{label} · {reasons[reason] || '请试听确认'}</summary>
    <p>{change.retry?'首轮匹配较弱，重新听写单句后找到候选。':'候选来自音频听写。'}
      {change.hint&&'辅助参考了'+hints[change.hint]+'，不计入评分。'}</p>
    {!!evidence.length&&<>
      <p>{support}/{evidence.length} 组评分偏向候选。差值为正表示候选得分更高，静音后差值下降说明声音提供了支持。分数为平均对数概率差，不能换算成正确率。</p>
      <table>
        <thead><tr><th>模型和音轨</th><th>复听</th><th>差值</th><th>静音后</th></tr></thead>
        <tbody>{evidence.map(e=><tr key={e.model+e.track}>
          <td>{e.model==='whisper-large-v3-turbo'?'Turbo':'Large V3'} · {e.track==='vocals'?'人声':'原声'}</td>
          <td>{votes[e.vote]}</td><td>{signed(e.margin)}</td><td>{signed(e.margin-e.gain)}</td>
        </tr>)}</tbody>
      </table>
    </>}
  </details>;
}
