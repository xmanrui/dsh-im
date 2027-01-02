# Proactive Delivery Guide

[简体中文](PROACTIVE_DELIVERY.md) · **English**

Proactive delivery lets an application send a text message through a bot connected to DSH-IM without waiting for a new user message. Sending a new message requires a stable `botId + targetId` pair. To update a Feishu card from the same Host, keep the signed receipt and target key returned when the card was created.

All nine built-in channels support proactive delivery: Weixin, Feishu, DingTalk, WeCom, QQ, Slack, Telegram, Discord, and WhatsApp.

## Quick start

1. Open **Settings → IM Bot** and find the bot that should send the message.
2. Select the gear icon in the bot card's upper-right corner.
3. Copy the **Bot ID** under **Call identifiers**.
4. Select **New target**, then choose a known conversation or select **Enter manually (advanced)** and enter the platform-native ID.
5. Review or enter the **Target ID**, target type, and native platform ID.
6. Select **Test**. After the target receives `DSH-IM 主动投递测试成功。`, select **Save target**.
7. Select **Copy call parameters** on the saved target and store the resulting `{ botId, targetId }` in the calling application.
8. Send messages through HTTP POST, same-Host `ctx.dshIm.send()`, or the Connection RPC `message.send` endpoint.

## Configure a delivery target

### 1. Get the Bot ID

`botId` is the real call identifier of the currently connected bot. Copy it from the settings page and treat it as an opaque string. Do not infer the channel from its prefix, and do not substitute the bot name, a platform App ID, or a masked ID from a card.

Targets belong to this bot record. Removing a bot also removes its delivery targets. After connecting it again, copy its `botId` again and recreate the required targets.

### 2. Create a target

After selecting **New target**, the page opens a **Choose from conversations** dropdown:

- Suggestions come from conversation mappings already persisted for this bot. They are neither a platform address book nor a complete, strictly time-ordered recent-chat list.
- A suggestion contains only the target type and native platform ID required for delivery. It does not contain a Harness `sessionId`, message text, message ID, conversation name, or last-active time.
- A target already configured in the dropdown is marked **Added** and disabled.
- When the dropdown is empty, send the bot a message on that platform and select **Refresh**. If it still does not appear, use **Enter manually (advanced)**.

Choosing a conversation only pre-fills a draft. It does not save anything automatically.

### 3. Understand Target ID

`targetId` is the stable alias you define for callers. It is not a platform user, group, or channel ID.

- It must be unique only within one bot. Different bots may use the same `targetId`.
- It may contain uppercase and lowercase letters, numbers, dots, underscores, colons, `@`, or hyphens, with a length of 1–128 characters.
- New targets default to `tgt_` plus 16 random hexadecimal characters, such as `tgt_7f3a91c8d2e64b10`.
- You may change it before the first save—for example, to `daily-report` or `release-alerts`.
- After saving, `targetId` is read-only. You may still edit the name, target type, and native route while callers keep using the same `botId + targetId` pair.

### 4. Test, save, and copy

The **Test** button appears in conversation-filled drafts, manually entered drafts, and edit forms:

- It is enabled only while the bot is online and every native ID required by the current target type is present.
- It tests the target type and native ID currently shown in the form. It does not create, update, or save the target first.
- Changing a tested native ID clears the old success result; test the new value again.
- The **Test** button on a saved target row tests that target's currently saved route.
- A successful test means the platform accepted the send request or its SDK returned success. It does not mean the message was read.

After saving, **Copy call parameters** copies JSON in this shape:

```json
{
  "botId": "bot_9577c8572d454122a4ef7fb4d8420a91",
  "targetId": "release-alerts"
}
```

### Configuration example: a Feishu alert group

Assume the Feishu bot has already received a message in the alert group:

1. Open that bot's settings page and copy its **Bot ID**.
2. Select **New target**, then choose the alert group from the dropdown.
3. Change the generated **Target ID** to `release-alerts` and set the display name to `Release alerts`.
4. Confirm that the target type is **Group** and the group Chat ID is filled in.
5. Select **Test** and confirm the test message in the Feishu group.
6. Select **Save target**, then **Copy call parameters**.

If the group Chat ID is edited later, callers can continue using the same `botId + release-alerts` pair.

## Two-way sync for any Session conversation

If your bot has saved delivery targets, turn on **Two-way Session sync** for the relevant direct message under **More bot settings → Delivery settings**. A notice below the target lists any global switches that are off. Select **Go to General settings → Delivery**, choose **Mirror messages typed in the Web UI** or **Deliver model answers** or both, then select **Save delivery settings**. Both switches default to off and apply to all bots. To receive just the final answer, turn on **Deliver model answers** alone.

1. Ordinary prompts and `/steer` inside that chat keep using the normal reply path. They are neither duplicated nor forwarded to another target.
2. After a successful turn from another source, only the **final answer** is sent to the chat — the text after the last tool call, not every step joined together and not the talk that precedes the tools: a turn submitted in the DSH Web GUI, a scheduled task (`schedule`, `deliveryMode: host`), an answered-question receipt, or a turn started by an internal notice such as `subagent-settled`.
3. Whether the Web input itself is mirrored into the chat and whether model answers are delivered is decided by **General settings → Delivery**; the two prefix icons apply to the mirrored input and to the answer respectively.
4. Only text the reader submitted in the DSH Web GUI is mirrored: the context snapshot the Host injects, schedule reminders, and internal notices are never echoed, and only the model answer is delivered. When the input mirror cannot be sent, that turn's answer is withheld too.
5. A channel that renders the answer itself — the Feishu process card — owns that delivery: the card carries the final answer, and plain text follows only when the card did not confirm it. One answer therefore reaches the chat once, never as a card and a copy of the same text. With both switches off, the card stops together with the text, because both read the same switches.
6. The address is read from the current binding before every delivery, so it follows `/session` changes and `/new` automatically; a Session with no binding is not delivered and raises no error, but the miss is logged with the Session, the channel and the conversation key — never the message body — so an empty chat stays diagnosable.

A service injection never decides where the turn came from: the context snapshot the Host prepends, a schedule reminder or an internal notice is only "one message of this turn", never proof that a service started it. The answer is delivered as a service turn only when no message of the turn came from the reader (the Web GUI or this chat); as soon as one message came from this chat, the chat answers for itself and the sync delivers nothing at all.

Bots without saved targets can deliver to a Session's sole binding. If several chats share a Session and the initiating chat is unknown, the plugin skips delivery through the binding. Explicit sync targets still follow their settings for Web and service messages. Only eligible private chats receive synced approvals and questions. Channels with an explicit remote `harnessBaseUrl` do not support current-Host Session sync.

### Feishu topics

A group thread and a direct chat topic can share a Session. The bot replies in the topic where you asked. It uses the background job's submission record to return results to that topic even if another chat has since asked a question. If the original topic switched Sessions, the plugin won't redirect the result to another chat still bound to the old Session. All topics sharing a Session share its model context. Send `/new` in a topic to give it separate history.

When the Session is bound to a single Feishu topic, enable **Deliver model answers** to send final answers there. This covers bot-managed topics in groups and direct chats, as well as native group threads. **Mirror messages typed in the Web UI** sends Web input to the same topic. Topics need no saved target. The destinations available for manual delivery, synced approvals and questions stay unchanged.

Older bindings may store only a native thread ID. The plugin looks up and verifies a reply anchor inside that thread. If it lacks read access or cannot verify the thread, it skips delivery and keeps the message out of the main chat. Sending the bot a message in the original thread lets it record the anchor. A timeout or an uncertain send result never triggers an automatic retry.

### Answering automatic goal questions in Telegram

To receive `ask_user_question` during an automatic `/goal` round, bind the Session with `/session`, enable **Two-way Session sync** on the Telegram private chat's delivery target, and enable **Deliver model answers** or **Mirror messages typed in the Web UI** under **General settings → Delivery**. Both global switches affect other bound chats. Enable only **Deliver model answers** if you want questions and final answers without mirroring Web input.

When exactly one eligible private chat matches, Telegram and Web accept the same question. The first valid answer wins. Tap a button for a single choice, or reply with text for multiple choices, a free-form answer, or a question delivered without buttons. Answering, cancelling the turn, or unbinding the chat removes the buttons. Switching Sessions with `/new` or `/session` leaves the original question available in Web.

Search the Host logs for `synced question` if a question is missing. The code `sync-disabled` means both global switches are off. The code `no-private-target` means no eligible private chat matched. With `multiple-chats`, each candidate receives only a reminder to answer on the desktop, without the question or its options.

### Answering Session questions in a QQ private chat

You can answer `ask_user_question` with text for tasks started in your QQ private chat, even with sync off. To receive questions from Web, desktop or automatic goal turns on the same DSH Host, enable **Two-way Session sync** on the bound QQ private chat's delivery target. Under **General settings → Delivery**, enable **Deliver model answers**, **Mirror messages typed in the Web UI**, or both. These global switches affect other bound chats.

When exactly one eligible private chat matches, reply with a number, a label or a free-form answer. Separate multiple choices with commas. The first valid answer from QQ or Web wins. If sync is off, multiple chats match or delivery fails, answer on the desktop. QQ will not queue your text as a new task while that question is pending. If QQ says an answer is being submitted, resend your next message once submission finishes.

Use `/status` to check the current state, the number of queued messages and how long the oldest has waited. While a QQ task or queue is active, `/new` and `/compact` immediately report that the chat is busy. Answer the question or use `/stop` to stop a task started in QQ. If only an external turn is waiting, `/new` can switch a regular binding and the original question stays open in Web. Chats bound to a DS Bot must first unbind it to switch Sessions.

## Delivery settings

**General settings → Delivery** stores plugin-wide settings rather than per-bot ones, in `<dshHome>/integrations/dsh-im/delivery-sync-settings.json`:

```json
{
  "version": 1,
  "deliverySync": {
    "mirrorUserInput": false,
    "deliverModelAnswers": false,
    "deliverIntermediateProgress": false,
    "progressIntervalMinutes": 5,
    "inputIcon": "",
    "modelIcon": ""
  }
}
```

- `mirrorUserInput` mirrors text from the web or desktop app to the chat. It defaults to off. You can leave it off and enable `deliverModelAnswers` to receive only model answers.
- `deliverModelAnswers`: deliver final answers for turns that did not start in this chat. All three switches are off on a fresh install or if the settings cannot be read.
- `deliverIntermediateProgress`: enable **Progress reports** under **General settings → Delivery → Session sync** and save. This switch is independent of final answers and defaults to off. Reports contain only user-facing updates, not internal reasoning or tool logs. Web and scheduled tasks report to targets with Session sync enabled; tasks started in IM report only to the original chat, even without Session sync.
- `progressIntervalMinutes`: a whole number from 1 to 1440, default 5. Each turn batches unsent updates and skips empty intervals. Remaining updates go out when the turn completes; final answers do not wait for the next interval.
- `inputIcon` / `modelIcon`: prefix icons for the mirrored input and for the model answer. Trimmed, at most 32 characters, no line breaks or control characters; an invalid value becomes the empty string, and an empty icon means no prefix. A non-empty icon renders as "icon, blank line, text".

The settings page reads and writes this document through `settings.delivery-sync.get` / `settings.delivery-sync.set` (`set` applies only the fields it carries). `settings.language.set` switches the message language between "same as the DSH interface" and `zh`/`en`/`ru`: the explicit choice outranks the DSH interface language, and the plugin `language` option still outranks both.

## Native fields for all nine channels

Choose a known conversation whenever possible. Obtain and enter a platform-native ID manually only when the target is missing from the suggestions.

| Channel | Target type | Required field | Example or note |
| --- | --- | --- | --- |
| Weixin | `user` | Weixin user ID (`toUserId`) | Enter the user ID that should receive messages |
| Feishu | `user` | Open ID (`openId`) | For example, `ou_xxx` |
| Feishu | `group` | Group Chat ID (`chatId`) | For example, `oc_xxx` |
| DingTalk | `user` | User ID (`userId`) | Enter the DingTalk user ID |
| DingTalk | `group` | Group Open Conversation ID (`openConversationId`) | Proactive delivery never uses a temporary `sessionWebhook` |
| WeCom | `user` | User ID (route field: `chatId`) | Enter the user ID for a direct message |
| WeCom | `group` | Group Chat ID (`chatId`) | Enter the group's `chatid` |
| QQ | `user` | User Open ID (`userOpenId`) | The platform's `user_openid` |
| QQ | `group` | Group Open ID (`groupOpenId`) | The platform's `group_openid` |
| Slack | `conversation` | Channel ID (`channelId`) | For example, `C0123456789` |
| Slack | `thread` | Channel ID + thread timestamp (`channelId`, `threadTs`) | For example, `1712345678.123456` |
| Telegram | `chat` | Chat ID (`chatId`) | A decimal string, such as `-1001234567890` |
| Telegram | `topic` | Chat ID + Topic ID (`chatId`, `messageThreadId`) | Topic ID must be a positive integer |
| Discord | `channel` | Channel ID (`channelId`) | DMs, channels, and Threads all use a messageable Channel ID |
| WhatsApp | `user` | User JID (`jid`) | For example, `8613800000000@s.whatsapp.net` |
| WhatsApp | `group` | Group JID (`jid`) | For example, `1234567890-123456@g.us` |

Native ID strings must be nonempty and have no leading or trailing whitespace. A target accepts only the fields required by the selected channel and type; extra fields are rejected.

## Send through HTTP POST

An ordinary external application can call the Host's proactive-delivery endpoint directly:

```bash
curl --request POST \
  http://127.0.0.1:3080/api/dsh-im/delivery/messages \
  --header 'Content-Type: application/json' \
  --data '{
    "botId": "bot_9577c8572d454122a4ef7fb4d8420a91",
    "targetId": "release-alerts",
    "text": "The build has completed."
  }'
```

A successful request returns:

```json
{ "sent": true }
```

The body accepts the required `botId`, `targetId`, and `text` fields, plus optional `format` (`plain` or `markdown`, default `plain`), with a maximum total JSON size of 1 MiB. Do not add a native platform route, `sessionId`, `chatRef`, temporary webhook, or `idempotencyKey`.

The fixed endpoint is `POST /api/dsh-im/delivery/messages`. It reuses the current DSH Host WebServer and does not open another port. Port `3080` is the default for the Web profile; use the address printed by the running Host when it differs.

The HTTP endpoint currently has no authentication and does not provide CORS. Use it only on the local machine or a trusted network; never expose it directly to the public internet.

## Update a Feishu card from the same Host

A Host plugin can create a card in a saved Feishu/Lark group or DM and update that message as new information arrives. The body displays the supplied text literally, including line breaks.

Check `ctx.dshIm?.cardVersion === 1` before calling either method. If the check fails, treat card delivery as unavailable.

```js
const { targetKey } = await ctx.dshIm.describeCardTarget(botId, targetId, { signal });
const { receipt: cardReceipt } = await ctx.dshIm.deliverCard(botId, targetId, firstText, { targetKey, signal });
await ctx.dshIm.deliverCard(botId, targetId, updatedText, { targetKey, receipt: cardReceipt, signal });
```

The example stores the signed card receipt `{ version: 1, targetKey, messageId, proof }` as `cardReceipt`. Only this receipt can update the card. Passing a [checked message receipt](docs/checked-proactive-receipts.md) from `sendChecked` fails with `invalid-card-receipt`.

Both writes confirm success with `{ sent: true, receipt }`. Keep the entire receipt with its `targetKey`. The key identifies the verified account and the saved destination. Editing the route invalidates the previous key. The receipt authenticates the exact message ID and key, and remains usable across remounts of the same loaded module. Reloading the IM module or restarting the Host rotates its in-memory signing key. An old or modified receipt fails with `error.code === 'invalid-card-receipt'`.

`error.dispatched === false` means the message SDK write never started. Once it starts, a missing confirmation, timeout or cancellation raises `send-result-unknown`. Preserve the existing binding on failure. Retrying a create after an uncertain result can produce a duplicate.

## Send from a plugin in the same Host

A consumer plugin can declare the `dshIm` injection and call the shared service directly without going through Connection RPC.

This minimal example sends one message when the plugin loads:

```js
export const inject = ['dshIm'];

export async function apply(ctx) {
  const result = await ctx.dshIm.send(
    'bot_9577c8572d454122a4ef7fb4d8420a91',
    'release-alerts',
    'The build has completed.',
  );

  if (result.sent !== true) {
    throw new Error('Proactive delivery did not return success');
  }
}
```

In a real plugin, call `ctx.dshIm.send()` from your existing scheduled job, build callback, or business-event handler. Its optional fourth argument supports an abort signal and a text format:

```js
await ctx.dshIm.send(botId, targetId, text, { signal }); // Keep existing default behavior
await ctx.dshIm.send(botId, targetId, '# Daily report\n\n**Checks complete**', {
  signal,
  format: 'markdown',
});
```

`format` accepts only `plain` and `markdown`, defaulting to `plain`. HTTP and `message.send` RPC accept the same optional field. Markdown uses the existing channel delivery paths, without starting a Session or a new stream:

| Channel | Markdown presentation |
| --- | --- |
| Feishu/Lark | Native Markdown card |
| Telegram | Rich Markdown, with the existing text fallback |
| QQ | Markdown message; known format rejection falls back for the current chunk |
| DingTalk | Proactive Markdown message; definite format rejection falls back to text |
| Slack | Standard Markdown block with top-level notification text; explicit block rejection falls back to the existing text sender |
| WeCom bot | Existing Markdown message type |
| Matrix | Sanitized HTML with a text body |
| Discord | Native Markdown in message content |
| WhatsApp | Limited conversion of common formatting; code is protected and complex syntax stays literal |
| WeCom app / Weixin | Full text, including code and link destinations |

Channels apply their own message limits and splitting. Feishu proactive cards retain their existing unsplit behavior and do not automatically resend as text after rejection or an uncertain result. Other newly added fallback paths only handle local formatting errors or definite format rejection; they do not resend accepted chunks or retry ambiguous network outcomes. Older Hosts may ignore `format`; load the updated plugin on the Host.

Session sync requests Markdown for the final assistant answer and plain text for mirrored Web input. Both follow the current Session binding. In a Feishu topic, the plugin replies inside the thread. It retries once as plain text in the same thread only if Feishu explicitly rejects the card format or size.

A same-Host plugin may also list the saved targets for one bot:

```js
const targets = await ctx.dshIm.listTargets(botId);
// [{ targetId, name?, kind, route }, ...]
```

A same-Host plugin may also register a known conversation route as a delivery target. Once registered, that `targetId` can be used with `send` and appears in the settings target list. This example registers a Feishu direct message, so `botId` must belong to a Feishu bot:

```js
await ctx.dshIm.createTarget(botId, {
  targetId: 'release-alerts',
  kind: 'user',
  route: { openId: 'ou_xxx' },
  name: 'Release alerts',       // optional
});
```

Both `kind` and `route` must match the bot's channel; see [Native fields for all nine channels](#native-fields-for-all-nine-channels). For example, a Feishu group uses `kind: 'group'` with `route: { chatId: 'oc_xxx' }`. A Telegram direct message or group uses `kind: 'chat'` with `route: { chatId: '123456789' }`, where the Chat ID must be a decimal string.

An existing `targetId` is rejected with `target-conflict`; updating or deleting a saved target still goes through the management RPC's `target.update` / `target.delete`.

Companion plugins can discover configured bots through the same Host service:

```js
const bots = await ctx.dshIm.listBots();
// [{ botId, channel }, ...]
```
The result contains stable public metadata only; it never includes credentials, platform routes, or target data.

On failure, the Promise rejects with an Error whose `code` is one of the public error codes below.

## Send through Connection RPC

Connection RPC is for a caller that already holds a `connection` client for the current DSH Host. The settings page also uses it to manage targets. Ordinary external applications should prefer the HTTP POST endpoint above.

First unwrap the RPC success and error envelopes:

```js
const DELIVERY_CHANNEL = '/dsh-im-delivery';

async function callDelivery(connection, endpoint, payload, signal) {
  const result = await connection.rpc.call(
    DELIVERY_CHANNEL,
    endpoint,
    payload,
    signal,
  );

  if (result?.ok !== true) {
    const error = new Error(result?.error?.message || 'delivery-failed');
    error.code = result?.error?.code || 'delivery-failed';
    throw error;
  }
  return result.value;
}
```

Then send text with the copied `botId + targetId` pair:

```js
const result = await callDelivery(connection, 'message.send', {
  botId: 'bot_9577c8572d454122a4ef7fb4d8420a91',
  targetId: 'release-alerts',
  text: 'The build has completed.',
});

// result: { sent: true }
```

`message.send` accepts `{ botId, targetId, text, format? }`; `format` must be `plain` or `markdown`. Do not add a native route, `sessionId`, `chatRef`, temporary webhook, or `idempotencyKey`.

### Example: deliver a daily report

```js
async function sendDailyReport(connection, summary) {
  try {
    await callDelivery(connection, 'message.send', {
      botId: 'bot_9577c8572d454122a4ef7fb4d8420a91',
      targetId: 'daily-report',
      text: `Daily operations summary\n\n${summary}`,
    });
  } catch (error) {
    if (error.code === 'bot-not-connected') {
      // Let the application decide whether to retry after reconnection.
      return { delivered: false, reason: 'offline' };
    }
    throw error;
  }
  return { delivered: true };
}
```

## Management RPC reference

The settings page manages targets through the same Connection RPC channel. Most callers need only `message.send`; use the other endpoints only when the caller must manage targets itself.

Every response is either `{ ok: true, value }` or `{ ok: false, error: { code, message, details } }`.

| Endpoint | Payload | Successful `value` |
| --- | --- | --- |
| `message.send` | `{ botId, targetId, text }` | `{ sent: true }` |
| `target.list` | `{ botId }` | `{ botId, channel, targets }` |
| `target.suggestion.list` | `{ botId }` | `{ botId, channel, suggestions }` |
| `target.create` | `{ botId, target: { targetId, name?, kind, route } }` | The complete created target |
| `target.update` | `{ botId, targetId, target: { name?, kind, route } }` | The complete updated target |
| `target.delete` | `{ botId, targetId }` | `{ deleted: true }` |
| `target.session-sync.set` | `{ botId, targetId, enabled }` | `{ enabled, state }`; manages DM sync from the local settings UI |
| `target.test` | `{ botId, targetId }` | `{ sent: true }` |
| `target.test` | `{ botId, target: { kind, route } }` | `{ sent: true }`; tests a draft without saving it |

Payloads are validated with exact fields. The inner `target` in `target.update` must not contain `targetId`; a draft test must not contain `targetId` or `name`. Every target returned by `target.list` includes read-only `sessionSync: { enabled, state }`, where `state` is `off`, `active`, `waiting`, or `unavailable`; the internal private-conversation key is never returned to the client.

## Error handling

An HTTP failure returns `{ "error": { "code", "message", "details" } }`. Same-Host and RPC calls use the same error codes without an HTTP status.

| Error code | HTTP status | Meaning and suggested action |
| --- | --- | --- |
| `bad-request` | 400 | Invalid request shape, ID format, JSON, or text; check field names and remove extra fields |
| `unknown-bot` | 404 | The current Host does not own this `botId`; copy it again from bot settings |
| `unknown-target` | 404 | The bot has no such `targetId`; check the copied pair or whether the target was deleted |
| `target-conflict` | 409 | The same bot already has this `targetId`; choose another alias |
| `invalid-target` | 422 | The target type or native ID violates this channel's rules; select the correct type and verify the ID |
| `bot-not-connected` | 503 | The bot is offline; let the caller decide whether to retry after reconnection |
| `target-rejected` | 422 | The platform explicitly rejected the target or the bot lacks permission; check platform permissions and the target ID |
| `delivery-failed` | 502 | A network, platform, or other safely redacted delivery failure; check bot state and Host logs |
| `session-sync-unavailable` | — | The target is not a confirmed current-Host DM, has no current Session, or uses a remote Harness; create it from a known DM and establish a Session first |
| `cancelled` | 408 | The call was cancelled; stop or start a new call as required by the application |

The HTTP protocol layer may also return `method-not-allowed` (405), `unsupported-media-type` (415), or `payload-too-large` (413).

## Delivery semantics and limits

- Proactive delivery currently accepts nonempty text only. This API does not send images, files, cards, or rich content.
- The maximum HTTP JSON request body is 1 MiB.
- `{ sent: true }` means the platform accepted the send request or its SDK returned success. It does not guarantee final delivery or a read receipt.
- DSH-IM stores no proactive-delivery history, generates no `deliveryHandle` or `idempotencyKey`, and performs no automatic retry.
- Retrying after a caller timeout can create duplicate messages. When business idempotency matters, the caller must store its own event ID and processing result.
- Normal delivery uses only a saved `botId + targetId`. Keep the native route in target configuration instead of sending it with every message.
- One call sends to one target. Notify multiple targets with separate calls and handle each result separately.
- Targets remain editable while a bot is offline, but testing and delivery require a connected bot.
- WeChat proactive sends, connection tests, and deferred task results use the latest `context_token` received from the corresponding user by that bot. Context is stored only in the Host account state and restored after restart; it is never included in delivery targets or returned to callers. Rebinding with a different login credential clears it. After upgrading, an inbound user message is needed to populate the cache.
- iLink server rules still govern whether WeChat accepts a send. Healthy long polling does not guarantee proactive delivery. If `ret=-2 prepare failed` persists, avoid repeated heartbeat messages as a renewal strategy; ask the recipient to send a message before retrying. This error alone does not establish login expiry, context expiry, or exhausted quota.
- Long proactive WeChat text uses the existing 1,800-character chunk budget. Synced assistant Markdown keeps complete code fences in each chunk. Each chunk consumes a platform send; splitting does not remove server quotas. A rejection or uncertain result stops delivery and reports failure without resending accepted chunks. Diagnostics identify the failed chunk and total chunk count.

- Failed WeChat proactive sends remain visible in the account’s latest message error, with sanitized diagnostics including the provider code and whether context was included. Healthy polling does not clear this error; a successful outbound send does. HTTP/RPC still return the existing `delivery-failed` error, with no automatic retry or disconnection of healthy long polling.

## HTTP and RPC reachability

The HTTP endpoint is registered only when the current Host provides a WebServer, and it uses that server's existing listen address and port. A Web profile normally defaults to `127.0.0.1:3080`, which is reachable only from the same machine. To call it from another machine, bind the WebServer to a reachable address in that profile's `cordis.patch.yml`, then restart the Host. For example:

```yaml
- id: webserver
  config:
    host: '0.0.0.0'
```

This also expands network reachability for the other pages and routes on that WebServer. Because the proactive-delivery HTTP endpoint currently has no authentication, use it only with a trusted LAN, firewall, or reverse proxy, and never expose it directly to the public internet.

Connection RPC accepts loopback callers by default. If a Web profile is deliberately served on a trusted LAN, it can reuse the existing Host authority in that profile's `cordis.patch.yml`:

```yaml
- id: xmanrui-dsh-im
  config:
    rpcAuthority: trusted-host
```

`trusted-host` is only a Host/Origin reachability boundary, not user authentication. Callers that can reach that trusted-network authority can also access bot-management endpoints. Enable it only on a trusted network.

## Troubleshooting

### The target conversation is missing from the dropdown

Send that bot a message on the platform, return to settings, and refresh. Suggestions are not a complete platform conversation directory. Use **Enter manually (advanced)** if the target still does not appear.

### The Test button is disabled

Make sure the bot is online and every native ID required by the current target type is present. A Slack Thread and a Telegram Topic both require two fields.

### Can Target ID be changed after saving?

No. You can edit its name, type, and native route without changing call parameters. If the alias itself must change, create a new target, migrate callers, and then delete the old target.

### Why not use sessionId?

A `sessionId` identifies a Harness Session. It is not a uniform, stable message address across the nine platforms. Proactive delivery uses the stable bot and saved-target pair instead.

### The test succeeded, but the recipient cannot see the message

A successful test proves only that the platform accepted the send. Check bot permissions, platform restrictions, target accuracy, and client-side filtering or archive settings.

## Checked proactive sending for companion plugins

The same-Host `dshIm` Service exposes `contractVersion: 1`, `describeBot(botId)` and `sendChecked(botId, targetId, text, options)`. Check `ctx.dshIm?.cardVersion === 1` separately before using `describeCardTarget` and `deliverCard`. The authenticated-account implementation supports Feishu/Lark and QQ. Other channels explicitly report `capability-unavailable` until they implement the contract. Existing `send`, HTTP and management RPC behavior remains unchanged.

`describeBot` returns `{version: 1, botId, channel, account: {fingerprint, name?}, connected, capabilities}`. The `proactive-text-checked` capability is not a user grant. Feishu/Lark resolves credentials through the credentials service and verifies the current platform Bot Open ID. QQ resolves the AppSecret through the credentials service and exchanges it for an access token with the QQ Open Platform to confirm that the AppID/AppSecret still authenticate. Feishu/Lark derives its lowercase SHA-256 fingerprint from UTF-8 `JSON.stringify({provider:'feishu', domain, appId, botOpenId})` in that field order; QQ derives it from `JSON.stringify({provider:'qq', appId, botId})`. It never returns credentials or tokens and rejects a principal different from the configured verified bot. Discovery is asynchronous during Host startup; refresh after channel initialization.

Options require `expectedFingerprint` and `expectedTargetDigest` and optionally accept `signal` and `format`. Derive the target digest from lowercase SHA-256 of UTF-8 `JSON.stringify({kind, route})`, with route keys sorted by ascending JavaScript string code-unit order. Names and aliases do not affect this digest. The service checks the currently saved target, freezes its normalized route, revalidates the authenticated account inside the account transition and sends that frozen route. Editing an alias during verification cannot redirect the request. Removing or changing a target before lookup rejects the request; after a request starts, changes cannot undo its external effect.

`account-unverified`, `account-changed`, `target-changed` and `capability-unavailable` are pre-send refusals; credential lookup and platform authentication failures also return `account-unverified`. `{sent:true}` still means platform acceptance, not delivery/read. SDK cancellation after start, timeout and other ambiguous outcomes are not proof that nothing was sent. The caller owns durable authorization, intent/attempt records and reconciliation and must not blindly retry. Provider Registration disposal or controller closure rejects checked sends whose SDK request has not started, including disposal during the final account verification; it cannot unsend an already started SDK request.

## Exclusive Feishu/Lark and QQ text intake (same Host)

Applications with their own durable message store can use `ctx.dshIm` (`inboundVersion: 1`) instead of the standalone DSH Session bridge. This is an opt-in Feishu/Lark and QQ capability; other channels and accounts that have never opted in retain their existing behavior.

```js
const account = await ctx.dshIm.describeBot(botId);
const dispose = await ctx.dshIm.consumeInbound(botId, {
  expectedFingerprint: account.account.fingerprint,
  signal: lifecycleSignal,
  async onEvent(event, { signal }) {
    // Authorize the conversation, deduplicate by provider event/message ID,
    // and commit into the application's canonical store before acknowledging.
    await application.acceptDurably(event, { signal });
    return { accepted: true };
  },
});
// Later, use the same verified account and the exact event.reply route:
await ctx.dshIm.replyChecked(botId, event.reply, 'Acknowledged', {
  expectedFingerprint: account.account.fingerprint,
  signal: lifecycleSignal,
});
// Release with the application's Registration/Fiber lifecycle:
dispose();
```

Check the account's `exclusive-text-consumer` and `reply-text-checked` capabilities before enabling reception. Only one consumer may own an account; conflicts fail with `consumer-conflict`. The Host-only callback is not exposed through browser RPC or HTTP.

A version-1 event contains `channel`, `botId`, authenticated `fingerprint`, `eventId`, `messageId`, `actor: {kind: 'user', id}`, `conversation: {kind: 'group' | 'dm', id}`, `mentions`, `mentionedAccount`, ISO `at`, original `text`, and `reply`. Feishu/Lark uses `reply: {messageId, conversationId, actorId, threadId?, rootId?, parentId?}` and `mentions: [{id, key, name?}]`. QQ uses `reply: {messageId, conversationId, actorId, scope: 'group' | 'c2c'}` (where `conversationId` is the group openid for groups and the user openid for private chats) and `mentions: [{id, name?}]`. These are platform-native IDs; optional server names are display-only; avatars and attachments are outside this slice. Bounded history is described below. Applications decide which conversations/messages to accept and when to wake an agent.

The mode is saved per account as `consumerMode: 'external-consumer'`. In that mode the native Session bridge, card callbacks and slash commands do not run. Releasing the consumer, losing its Registration, or restarting the Host does not restore standalone processing; intake fails closed until a consumer registers again. Returning to standalone requires an explicit configuration change and reconnect. A consumer must cooperate with cancellation while committing; releasing a consumer cannot undo an application commit already completed.

QQ accounts default to standalone mode. When any account uses exclusive intake, the whole QQ configuration file uses version 2. Older plugins reject that file so they cannot silently restart standalone replies. Before downgrading, stop the Host and external consumers, back up the QQ configuration, explicitly change every exclusive account’s `consumerMode` to `standalone`, and set the file’s `version` to `1`. Releasing a consumer alone leaves exclusive mode enabled.

Feishu/Lark checked replies re-read the original message and compare sender, conversation, thread, root and parent IDs before sending. A topic reply uses Lark's original-topic reply operation; it never falls back to the group mainline. Missing/changed sources fail with `stale-route`. QQ checked replies require a connected, verified account and a registered exclusive consumer. They send a passive reply using the event's original message route; QQ does not re-read the source message. An SDK failure after attempting the reply returns `reply-result-unknown`: inspect the external conversation before retrying. Provider redelivery has no resume cursor and may have gaps; this contract does not promise exactly-once transport, message-read receipts, or cross-account replies. Keep deduplication and durable delivery intents in the application.

## Bounded Feishu/Lark context reads (same Host)

An active exclusive consumer may call the optional `dshIm.historyChecked(botId, source.reply, query, {expectedFingerprint, signal})`. Check `history-text-checked`, and also `thread-history-text-checked` for a thread. Query is `{scope: 'group' | 'nearby' | 'thread', limit: 1..20, cursor?: string}`. There is no browser/HTTP history endpoint. The verified account and live consumer lease are required; standalone accounts cannot read through this contract.

Each call re-fetches the source and compares its author, chat, thread, root and parent IDs before listing. `group` lists the source chat; `nearby` uses a bounded five-minute-before/after chat time window, not a native around-message API; `thread` lists the native thread. The response is `{version:1, scope, events, omitted, hasMore, nextCursor?, window?, coverage:'provider-visible-human-text'}`. At most `limit` provider records are inspected; unsupported, deleted, application-sent or invalid text is counted as omitted. Pagination is explicit, one page per call. The caller binds its continuation to the same source/query. History-derived events use `history:<messageId>` as event ID; deduplicate with the native message ID alongside received events.

Only visible Human text is returned, with the same normalized event shape. Optional platform `sender_name` and mention `name` are display labels, never identity or authorization; missing names remain absent. No directory lookup or Human token fallback is performed. A read does not admit ordinary messages to an Inbox, wake an agent, reply, mark a message read, or synchronize withdrawal. The companion application owns those decisions and canonical persistence.

Missing Bot permissions return `history-permission-denied`; missing/changed source IDs return `stale-route`; an anchor without a thread returns `thread-unavailable`; provider failures or malformed pagination return `history-unavailable`. Unrelated chat/thread records fail with `untrusted-source`. Caller cancellation, consumer release, Host close and Provider replacement discard in-flight results. The consumer must retain its lifetime until the read completes. This capability is neither a complete transcript guarantee nor provider-wide search.

```js
const page = await ctx.dshIm.historyChecked(botId, event.reply,
  { scope: 'thread', limit: 10 },
  { expectedFingerprint: account.account.fingerprint, signal: lifecycleSignal });
// Persist/reconcile only after application authorization. Do not turn reads into intake.
```
