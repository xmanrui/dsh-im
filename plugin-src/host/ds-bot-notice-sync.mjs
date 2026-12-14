/**
 * Tell the bound chat about two DS Bot states that never reach an IM reader:
 * a pending secret request and a shown view.
 *
 * DS Bot ends the turn that asks for either and stores them in its own state
 * (`secretRequests`, `views`) instead of raising `user-questions/request` or
 * `approval/request`, so a chat bound to that Bot's session saw nothing at all.
 * The Host is the only side that may read those records, so this watches turn
 * ends and announces each record once through the ordinary bound-chat text
 * route.
 *
 * The notice is deliberately text: a secret is typed on the computer or phone,
 * and a view is interacted with in whichever client renders it. What the chat
 * owes the reader is the fact that something is waiting and where to look.
 */
export function installDsBotNoticeSync(ctx, deliveryService, {
  logger = console,
  /**
   * Per-channel card builders: `{ feishu: ({requestId, name, purpose}) => cardJson }`.
   * A channel without a builder (or one whose builder throws) gets the plain
   * text notice instead, so every chat keeps working.
   */
  channelCards = null,
} = {}) {
  /** Last announced record per session: `{ secret: Set<id>, view: string }`. */
  const announced = new Map();
  let closed = false;
  let queue = Promise.resolve();

  const stateOf = (sessionId) => {
    let entry = announced.get(sessionId);
    if (!entry) {
      entry = { secret: new Set(), view: null };
      announced.set(sessionId, entry);
    }
    return entry;
  };

  /** One line naming the request without ever carrying its value. */
  const secretNotice = (request) => {
    const label = typeof request?.name === 'string' && request.name.trim()
      ? `「${request.name.trim().slice(0, 80)}」`
      : '';
    const purpose = typeof request?.purpose === 'string' && request.purpose.trim()
      ? `：${request.purpose.trim().slice(0, 200)}`
      : '';
    return `🔑 需要填写密钥${label}${purpose}\n请在电脑或手机 DSH 上填写，聊天里不会显示密钥内容。`;
  };

  /**
   * The same request as an interactive card when the channel can render one.
   *
   * A channel that accepts a typed value (Feishu Card 2.0 `input` inside a
   * `form`) lets the reader submit from the chat itself; the card is replaced on
   * submit so the typed field does not stay on screen. A channel without that
   * capability falls back to the text notice.
   */
  const secretCard = (target, request) => {
    const build = channelCards?.[target?.channel];
    if (typeof build !== 'function') return null;
    try {
      return build({ requestId: request.id, name: request.name, purpose: request.purpose });
    } catch (error) {
      logger.warn?.('[dsh-im] DS Bot card build failed, falling back to text:', error?.code ?? error?.name);
      return null;
    }
  };

  /** The same request as a viewable card when the channel can render one. */
  const viewNotice = (view) => {
    const title = typeof view?.title === 'string' && view.title.trim()
      ? `「${view.title.trim().slice(0, 80)}」`
      : '';
    return `📋 有一个待查看的卡片${title}\n请在电脑或手机 DSH 上打开。`;
  };

  /** Deliver one notice to each chat currently syncing this Session. */
  const send = async (sessionId, text, card) => {
    const targets = await deliveryService.listSessionSyncTargets?.(sessionId) ?? [];
    if (targets.length === 0) return false;
    // A synced chat may be a saved delivery target or a DS Bot binding; only a
    // saved target has a card fingerprint, so ask the channel which of these
    // targets it can address with a card before trying.
    let cardTargets = [];
    try {
      cardTargets = await deliveryService.listCardTargets?.(sessionId) ?? [];
    } catch { cardTargets = []; }
    let sent = false;
    for (const target of targets) {
      // A card needs a saved route to fingerprint. A conversation bound as a DS
      // Bot binding resolves to the saved target that syncs the same chat, so
      // the card is addressed there while text keeps the binding id.
      const cardEntry = cardTargets.find((entry) => (
        entry.botId === target.botId && entry.targetId === target.targetId
      ));
      const cardJson = card && cardEntry ? card(target) : null;
      if (cardJson) {
        const routeId = cardEntry.cardTargetId ?? target.targetId;
        try {
          const described = await deliveryService.describeCardTarget?.(target.botId, routeId, {});
          if (described?.targetKey) {
            await deliveryService.deliverCard(
              target.botId, routeId, cardJson, { targetKey: described.targetKey },
            );
            sent = true;
            continue;
          }
        } catch (error) {
          logger.warn?.('[dsh-im] DS Bot card notice failed, falling back to text:', error?.code ?? error?.name);
        }
      }
      try {
        await deliveryService.sendSessionSyncText(
          target.botId, target.targetId, sessionId, text, {},
        );
        sent = true;
      } catch (error) {
        logger.warn?.('[dsh-im] DS Bot notice delivery failed:', error?.code ?? error?.name);
      }
    }
    return sent;
  };

  const announce = async (sessionId) => {
    const entry = stateOf(sessionId);

    // Secret requests: one notice per request id, retired when it settles.
    let requests = [];
    try { requests = await deliveryService.dsBot?.secretRequests?.(sessionId) ?? []; } catch { requests = []; }
    if (closed) return;
    const open = new Set();
    for (const request of requests) {
      open.add(request.id);
      if (entry.secret.has(request.id)) continue;
      // Mark before sending so a slow chat cannot produce two notices.
      entry.secret.add(request.id);
      const sent = await send(
        sessionId,
        secretNotice(request),
        (target) => secretCard(target, request),
      );
      if (!sent) {
        // Not announced after all: let a later turn retry it.
        entry.secret.delete(request.id);
      }
      if (closed) return;
    }
    // Forget settled ids so the set cannot grow without bound.
    for (const id of entry.secret) if (!open.has(id)) entry.secret.delete(id);

    // A view is announced once by id; a different view is a new notice.
    let view = null;
    try { view = await deliveryService.dsBot?.view?.(sessionId) ?? null; } catch { view = null; }
    if (closed || !view) return;
    if (entry.view === view.id) return;
    entry.view = view.id;
    if (!await send(sessionId, viewNotice(view))) entry.view = null;
  };

  const refresh = (sessionId) => {
    queue = queue.then(async () => {
      if (closed) return;
      let sessions;
      try { sessions = await deliveryService.listDsBotSessions(); } catch { return; }
      if (closed) return;
      const bound = new Set(sessions.map((entry) => entry.sessionId));
      for (const id of announced.keys()) if (!bound.has(id)) announced.delete(id);
      for (const id of bound) {
        if (sessionId && id !== sessionId) continue;
        try { await announce(id); } catch { /* one session never stops the rest */ }
        if (closed) return;
      }
    }).catch((error) => logger.warn?.('[dsh-im] DS Bot notice sync failed:', error?.code ?? error?.name));
    return queue;
  };

  const dispose = ctx.on('session/event', (session, event) => {
    // A turn end is the moment a request or a view can first exist.
    if (event?.type === 'turn/end') void refresh(session?.id);
  }, { global: true });

  const close = () => {
    closed = true;
    dispose?.();
    announced.clear();
  };
  ctx.effect?.(() => close, 'dsh-im: DS Bot notice sync');

  // Announce anything that was already waiting when the Host started.
  const ready = refresh();
  return { ready, refresh, close };
}
