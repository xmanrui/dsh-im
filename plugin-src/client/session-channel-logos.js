import { parseSessionChannelTitle, SESSION_CHANNEL_PROJECTION } from '../../src/channels/shared/session-channel-labels.mjs';
import {
  WeixinLogoGlyph, FeishuLogoGlyph, DingtalkLogoGlyph, WecomLogoGlyph, QqLogoGlyph,
  SlackLogoGlyph, TelegramLogoGlyph, DiscordLogoGlyph, WhatsappLogoGlyph, OfficeLogoGlyph,
  IMessageLogoGlyph, MatrixLogoGlyph,
  RuliuLogoGlyph,
} from './channel-logos.js';

const GLYPHS = Object.freeze({
  weixin: [WeixinLogoGlyph, '#07c160'],
  feishu: [FeishuLogoGlyph, '#3370ff'],
  dingtalk: [DingtalkLogoGlyph, '#1677ff'],
  wecom: [WecomLogoGlyph, '#3370ff'],
  qq: [QqLogoGlyph, '#12b7f5'],
  slack: [SlackLogoGlyph, '#e01e5a'],
  telegram: [TelegramLogoGlyph, '#229ed9'],
  discord: [DiscordLogoGlyph, '#5865f2'],
  whatsapp: [WhatsappLogoGlyph, '#25d366'],
  imessage: [IMessageLogoGlyph, '#3478f6'],
  matrix: [MatrixLogoGlyph, '#1a8f6f'],
  ruliu: [RuliuLogoGlyph, '#4987F4'],
  office: [OfficeLogoGlyph, '#f97316'],
});
const CHANNEL_ATTR = 'data-dsh-im-session-channel';
const TITLE_ATTR = 'data-dsh-im-session-text';
const MARKED = `[${CHANNEL_ATTR}]`;
const ROW = '[role="treeitem"][aria-selected]';
const SVG_NS = 'http://www.w3.org/2000/svg';
const installations = new WeakMap();

function hasClassPart(element, part) {
  return [...element.classList].some((token) => token.split(/[_-]/u).includes(part));
}

function titleOf(row) {
  if (!row.matches(ROW) || row.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) return null;
  let title;
  if (row.tagName === 'DIV' && hasClassPart(row, 'sessionRow')) {
    title = [...row.children].find((child) => child.tagName === 'SPAN' && hasClassPart(child, 'title'));
    // DSH 0.2.3 MarqueeText translates only the inner span. Decorate it so
    // the logo and replacement title follow the Host's own animation.
    const travel = title?.firstElementChild;
    if (travel?.tagName === 'SPAN' && title.childNodes.length === 1
      && hasClassPart(title, 'text') && hasClassPart(travel, 'travel') && !title.isContentEditable) {
      title = travel;
    }
  } else if (['BUTTON', 'DIV'].includes(row.tagName) && hasClassPart(row, 'searchResultRow')) {
    const heading = [...row.children].find((child) => hasClassPart(child, 'searchResultHeading'));
    title = heading && [...heading.children].find((child) => child.tagName === 'SPAN' && hasClassPart(child, 'searchResultTitle'));
  }
  // Never cover inline rename inputs, highlighted search markup, or a future
  // row structure that this adapter does not understand.
  return title?.childNodes.length === 1 && title.firstChild.nodeType === 3
    && !title.isContentEditable ? title : null;
}

/** Serialize the existing, static SVG glyphs without mounting React nodes. */
function logoUri(document, channel) {
  const [Glyph, color] = GLYPHS[channel];
  const render = (node) => {
    if (!['svg', 'path'].includes(node.type)) throw new Error('Unsupported channel logo element');
    const element = document.createElementNS(SVG_NS, node.type);
    for (const [name, value] of Object.entries(node.props)) {
      if (name === 'children') continue;
      const attribute = name.startsWith('stroke')
        ? name.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)
        : name;
      element.setAttribute(attribute, String(value));
    }
    for (const child of [node.props.children].flat().filter(Boolean)) element.appendChild(render(child));
    return element;
  };
  const svg = render(Glyph({ size: 16 }));
  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('color', color);
  return `data:image/svg+xml,${encodeURIComponent(svg.outerHTML)}`;
}

// Normal rows expose the Session id even during a turn or after a rename.
// Search rows have no id in DSH 0.2/0.3. Resolve only unambiguous matches
// against the host catalog, including Web rows in the ambiguity check.
function channelLookup(sessions) {
  let previous;
  let byTitle;
  return (row, title) => {
    const catalog = sessions?.getSnapshot?.();
    if (!catalog?.byId) return undefined;
    const key = row.getAttribute('data-row-key');
    if (key?.startsWith('session:')) {
      return catalog.byId[key.slice(8)]?.projectionValues?.[SESSION_CHANNEL_PROJECTION];
    }
    if (!hasClassPart(row, 'searchResultRow')) return undefined;
    if (previous !== catalog) {
      previous = catalog;
      byTitle = new Map();
      for (const session of Object.values(catalog.byId)) {
        const name = session.title ?? session.displayTitle;
        if (name) byTitle.set(name, byTitle.has(name) ? null : session.projectionValues?.[SESSION_CHANNEL_PROJECTION]);
      }
    }
    return byTitle.get(title);
  };
}

function createInstallation(document, sessions) {
  const lookup = channelLookup(sessions);
  const view = document.defaultView;
  const ready = new Set();
  const owned = new Map();
  const queued = new Set();
  const images = [];
  let closed = false;
  let scheduled = false;
  const style = document.createElement('style');
  style.dataset.pluginCss = 'dsh-im-session-channel-logos';
  const uris = Object.fromEntries(Object.keys(GLYPHS).map((channel) => [channel, logoUri(document, channel)]));
  style.textContent = `
/* Plain titles keep the Host's real text, clipping and marquee metrics. */
${MARKED}::before {
  content: "";
  display: inline-block;
  vertical-align: -3px;
  width: 16px;
  height: 16px;
  margin-inline-end: 6px;
  background: var(--dsh-im-session-logo) center / contain no-repeat;
  pointer-events: none;
}
/* Older builds stored a channel prefix. Cover that text only for display. */
${MARKED}[${TITLE_ATTR}] {
  /* Keep the Host's clipping on the outer cell. At rest the inner span
     needs a box for the overlay, with visible overflow for scrollWidth. */
  display: block;
  position: relative;
  -webkit-text-fill-color: transparent;
  text-overflow: clip !important;
}
${MARKED}[${TITLE_ATTR}]::before {
  position: absolute;
  inset-inline-start: 0;
  top: 50%;
  transform: translateY(-50%);
}
${MARKED}[${TITLE_ATTR}]::after {
  content: attr(${TITLE_ATTR}) / "";
  position: absolute;
  inset: 0;
  inset-inline-start: 22px;
  -webkit-text-fill-color: currentColor;
  text-indent: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  pointer-events: none;
}
/* Both the older scrollLeft implementation and MarqueeText's translated
   child must carry the complete title, without a pre-clipped ellipsis. */
${MARKED}[${TITLE_ATTR}]:is([data-scrolled], [data-clipped])::after,
[data-marquee] > ${MARKED}[${TITLE_ATTR}]::after {
  inset-inline-end: auto;
  width: max-content;
  overflow: visible;
  text-overflow: clip;
}
${Object.entries(uris).map(([channel, uri]) => `[${CHANNEL_ATTR}="${channel}"] { --dsh-im-session-logo: url("${uri}"); }`).join('\n')}
`;
  document.head.appendChild(style);

  const restore = (title) => {
    const previous = owned.get(title);
    if (!previous) return;
    owned.delete(title);
    for (const [attribute, value] of previous) {
      if (value === null) title.removeAttribute(attribute);
      else title.setAttribute(attribute, value);
    }
  };
  const update = (row) => {
    const title = row.isConnected ? titleOf(row) : null;
    for (const marked of row.querySelectorAll(MARKED)) {
      if (marked !== title) restore(marked);
    }
    if (!title) return;
    const content = title.textContent;
    const projected = lookup(row, content);
    // A known null is a Web session, even if the user typed a channel label.
    // A missing key can be an old Host or a cold pre-upgrade checkpoint.
    const legacy = parseSessionChannelTitle(content);
    const channel = projected === undefined ? legacy?.channel : projected;
    if (!ready.has(channel)) {
      restore(title);
      return;
    }
    if (!owned.has(title)) {
      owned.set(title, [CHANNEL_ATTR, TITLE_ATTR].map((attribute) => [attribute, title.getAttribute(attribute)]));
    }
    // React retains its original text node, content, row, and handlers. Only
    // plugin-owned attributes drive the visual replacement via pseudo-elements.
    if (legacy?.channel === channel) {
      if (title.getAttribute(TITLE_ATTR) !== legacy.title) title.setAttribute(TITLE_ATTR, legacy.title);
    } else if (title.hasAttribute(TITLE_ATTR)) title.removeAttribute(TITLE_ATTR);
    if (title.getAttribute(CHANNEL_ATTR) !== channel) title.setAttribute(CHANNEL_ATTR, channel);
  };
  const schedule = () => {
    if (closed || scheduled || !queued.size) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (closed) return;
      const rows = [...queued];
      queued.clear();
      for (const row of rows) {
        try {
          update(row);
        } catch {
          for (const marked of row.querySelectorAll(MARKED)) restore(marked);
        }
      }
    });
  };
  const collect = (node, descendants = false) => {
    const element = node.nodeType === 1 ? node : node.parentElement;
    if (!element) return;
    const row = element.closest(ROW);
    if (row) queued.add(row);
    if (descendants) {
      for (const child of element.querySelectorAll(ROW)) queued.add(child);
      // Also restore an already decorated title moved outside a recognized row.
      const marked = [...element.querySelectorAll(MARKED)];
      if (owned.has(element)) marked.push(element);
      for (const title of marked) {
        const owner = title.closest(ROW);
        if (owner) queued.add(owner);
        else restore(title);
      }
    }
    schedule();
  };
  const observer = new view.MutationObserver((records) => {
    if (closed) return;
    for (const record of records) {
      collect(record.target, record.type === 'attributes');
      if (record.type !== 'childList') continue;
      for (const node of record.addedNodes) collect(node, true);
      for (const node of record.removedNodes) {
        if (node.nodeType !== 1 || node.isConnected) continue;
        if (owned.has(node)) restore(node);
        for (const title of node.querySelectorAll(MARKED)) restore(title);
      }
    }
  });
  observer.observe(document.body, {
    subtree: true, childList: true, characterData: true,
    attributes: true, attributeFilter: ['class', 'role', 'aria-selected', 'contenteditable', 'data-row-key'],
  });

  // The channel may arrive after the title, without any DOM mutation.
  const unsubscribe = sessions?.subscribe?.(() => {
    for (const row of document.querySelectorAll(ROW)) queued.add(row);
    schedule();
  });

  // Keep the original text visible until the actual SVG has loaded.
  for (const [channel, uri] of Object.entries(uris)) {
    const image = new view.Image();
    images.push(image);
    image.onload = () => {
      if (closed) return;
      ready.add(channel);
      collect(document.body, true);
    };
    image.src = uri;
  }
  return () => {
    closed = true;
    unsubscribe?.();
    observer.disconnect();
    queued.clear();
    for (const image of images) image.onload = null;
    for (const title of [...owned.keys()]) restore(title);
    style.remove();
  };
}

/** Browser-only enhancement; unknown/unsupported surfaces keep text prefixes. */
export function installSessionChannelLogos(document = globalThis.document, sessions) {
  const view = document?.defaultView;
  if (!document?.body || !document?.head || !view?.MutationObserver || !view?.Image
    || !view.CSS?.supports?.('content', `attr(${TITLE_ATTR}) / ""`)
    || !view.CSS.supports('-webkit-text-fill-color', 'transparent')) return () => {};
  let entry = installations.get(document);
  if (!entry) {
    try {
      entry = { references: 0, close: createInstallation(document, sessions) };
    } catch {
      return () => {};
    }
    installations.set(document, entry);
  }
  entry.references += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.references -= 1;
    if (entry.references > 0) return;
    entry.close();
    installations.delete(document);
  };
}
