export const RULIU_STYLE_ID = 'xmanrui-dsh-im-ruliu-settings';

const CSS = String.raw`
.dim-ruliuPage { --ddt-accent: #2468f2; --ddt-accent-deep: #174fc4; --ddt-accent-wash: #eef3ff; }
.dim-ruliuAvatar, .dim-ruliuBrand { color: #2468f2; background: #fff; border: 1px solid var(--dsw-alias-border-l2, #e5e6eb); }
.dim-ruliuAvatar svg, .dim-ruliuBrand svg { display: block; }
.dim-ruliuHint { margin: 0 0 12px; color: var(--dsw-alias-label-secondary, #646a73); font-size: 12px; line-height: 1.6; }
.dim-ruliuSettings { display: grid; gap: 10px; }
.dim-ruliuCallbackBox { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border: 1px dashed var(--dsw-alias-border-l2, #e5e6eb); border-radius: 8px; }
.dim-ruliuCallbackBox strong { font-size: 12px; color: var(--dsw-alias-label-secondary, #646a73); }
.dim-ruliuCallbackRow { display: flex; gap: 8px; align-items: center; }
.dim-ruliuCallbackRow input { flex: 1 1 auto; min-width: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
`;

export function installRuliuStyles() {
  if (typeof document === 'undefined') return () => {};
  const existing = document.querySelector(`style[data-plugin-css="${RULIU_STYLE_ID}"]`);
  if (existing) return () => {};
  const style = document.createElement('style');
  style.dataset.plugin = '@xmanrui/dsh-im';
  style.dataset.pluginCss = RULIU_STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
  return () => style.remove();
}
