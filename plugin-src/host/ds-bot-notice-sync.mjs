import { t } from '../../src/channels/shared/i18n.mjs';

// DS Bot stores secret requests and views in state rather than emitting the
// ordinary Harness interactions. Only describe the request, never its value.
function secretNotice(request) {
  const label = typeof request.name === 'string' && request.name.trim()
    ? `「${request.name.trim().slice(0, 80)}」` : '';
  const purpose = typeof request.purpose === 'string' && request.purpose.trim()
    ? `：${request.purpose.trim().slice(0, 200)}` : '';
  if (request.kind === 'allow') {
    return t('🔑 需要授权使用已有密钥{label}{purpose}\n请在电脑或手机 DSH 上确认授权，无需重新填写密钥。', { label, purpose });
  }
  return t('🔑 需要填写密钥{label}{purpose}\n请在电脑或手机 DSH 上填写，请勿在聊天中发送密钥。', { label, purpose });
}

function viewNotice(view) {
  const title = typeof view.title === 'string' && view.title.trim()
    ? `「${view.title.trim().slice(0, 80)}」` : '';
  return t('📋 有一个待查看的卡片{title}\n请在电脑或手机 DSH 上打开。', { title });
}

export function installDsBotNoticeSync(ctx, deliveryService, {
  logger = console, channelCards = null,
} = {}) {
  // Session -> pending request/view -> destinations that actually received it.
  // Refreshes are serialized. A failed lookup or send never marks a target sent.
  const announced = new Map();
  let closed = false;
  let queue = Promise.resolve();

  const retire = (records, key) => {
    records.get(key)?.controller.abort();
    records.delete(key);
  };

  const send = async (sessionId, records, key, targets, text, request) => {
    let record = records.get(key);
    if (!record) {
      record = { sent: new Set(), controller: new AbortController() };
      records.set(key, record);
    }
    const { signal } = record.controller;
    for (const target of targets) {
      if (closed || signal.aborted) return;
      const { channel, botId, targetId } = target;
      const destination = JSON.stringify([channel, botId, targetId]);
      if (record.sent.has(destination)) continue;
      const build = request && channelCards?.[channel];
      if (typeof build === 'function' && typeof deliveryService.deliverSecretCard === 'function') {
        try {
          const card = build({ requestId: request.id, name: request.name, purpose: request.purpose,
            delivery: request.delivery });
          const result = await deliveryService.deliverSecretCard(target, sessionId, request, card, { signal });
          if (result?.sent) {
            record.sent.add(destination);
            continue;
          }
        } catch (error) {
          // An unconfirmed create may already be visible. Never follow it
          // with a second write to the same destination.
          if (error?.code === 'send-result-unknown') {
            record.sent.add(destination);
            logger.warn?.('[dsh-im] DS Bot card delivery could not be confirmed');
            continue;
          }
          logger.warn?.('[dsh-im] DS Bot card unavailable, falling back to text');
        }
      }
      if (closed || signal.aborted) return;
      try {
        await deliveryService.sendSessionSyncText(botId, targetId, sessionId, text, { signal });
        record.sent.add(destination);
      } catch (error) {
        if (error?.code === 'send-result-unknown') record.sent.add(destination);
        logger.warn?.('[dsh-im] DS Bot notice delivery failed:', error?.code ?? error?.name);
      }
    }
  };

  const announce = async (sessionId) => {
    const records = announced.get(sessionId) ?? new Map();
    announced.set(sessionId, records);
    // Distinguish a failed read from a confirmed empty result. Only the latter
    // retires an existing form and clears its delivery history.
    const [requests, view] = await Promise.allSettled([
      deliveryService.dsBot.secretRequests(sessionId),
      deliveryService.dsBot.view(sessionId),
    ]);
    if (closed) return;
    const notices = new Map();
    if (requests.status === 'fulfilled') {
      for (const request of requests.value) {
        // Saving a key elsewhere can turn a fill into an access request
        // without changing its id. Retire the old form on that transition.
        const key = `secret:${request.kind}:${request.delivery}:${request.id}`;
        notices.set(key, { request: request.kind === 'allow' ? null : request, text: secretNotice(request) });
      }
    }
    if (view.status === 'fulfilled' && view.value) {
      notices.set(`view:${view.value.id}`, { text: viewNotice(view.value) });
    }
    for (const key of records.keys()) {
      const read = key.startsWith('secret:') ? requests : view;
      if (read.status === 'fulfilled' && !notices.has(key)) retire(records, key);
    }
    if (!notices.size) return;
    const targets = await deliveryService.listSessionSyncTargets(sessionId);
    for (const [key, { request, text }] of notices) {
      if (closed) return;
      await send(sessionId, records, key, targets, text, request);
    }
  };

  const refresh = (sessionId) => {
    queue = queue.then(async () => {
      if (closed) return;
      const sessions = await deliveryService.listDsBotSessions({ strict: true });
      if (closed) return;
      const bound = new Set(sessions.map((entry) => entry.sessionId));
      for (const [id, records] of announced) {
        if (bound.has(id)) continue;
        for (const key of records.keys()) retire(records, key);
        announced.delete(id);
      }
      for (const id of bound) {
        if (sessionId && id !== sessionId) continue;
        try { await announce(id); } catch (error) {
          logger.warn?.('[dsh-im] DS Bot notice sync failed:', error?.code ?? error?.name);
        }
        if (closed) return;
      }
    }).catch((error) => logger.warn?.('[dsh-im] DS Bot notice sync failed:', error?.code ?? error?.name));
    return queue;
  };

  const dispose = ctx.on('session/event', (session, event) => {
    if (event?.type === 'turn/end' || (event?.type === 'user/message' && announced.get(session?.id)?.size)) {
      void refresh(session?.id);
    }
  }, { global: true });

  const close = () => {
    closed = true;
    dispose?.();
    for (const records of announced.values()) for (const key of records.keys()) retire(records, key);
    announced.clear();
  };
  ctx.effect?.(() => close, 'dsh-im: DS Bot notice sync');
  return { ready: refresh(), refresh, close };
}
