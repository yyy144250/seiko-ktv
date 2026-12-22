/**
 * 品牌标识组件。纯展示，不持有 React state，也不调用 `window.kana`。
 * 项目库页和工作室侧栏共用同一套 `Brand`。
 */

/** 渲染 seiko / KTV STUDIO 标识。 */
export function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark" aria-hidden="true">♪</span>
      <div>
        seiko
        <small>KTV STUDIO</small>
      </div>
    </div>
  );
}
