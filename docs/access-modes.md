# Access modes

New Telegram bots use separate allowlists for direct messages and groups. Existing bots keep their saved settings.

1. Send the bot any direct message, such as “hello”. While the DM allowlist is empty, the bot replies with your numeric Telegram User ID and setup instructions. No `/start` command is needed.
2. In **DSH Settings → IM bots → Telegram**, open **More settings → Access settings → Direct message** for that bot. Click **+** to add your ID. Select **Can run commands** if you want to use commands such as `/help` or `/status`.
3. Save and send a new message. The setup reply is generated locally and never grants access, creates a session, or calls the model.

Once the DM allowlist has an entry, the bot silently ignores senders outside that list. Groups have separate access and command permissions and never receive the setup reply.

Each WhatsApp bot also has its own access mode. Existing bots migrate to **Only me**, which is also the default for newly linked bots and accepts only self-chat messages from the linked account. **Selected contacts** additionally accepts direct messages from allowlisted phone numbers and ignores groups. Enter one number with its country or region code per line; a leading `+` is optional. **Open responses** accepts all direct messages, group messages sent by the linked account, and mentions of or replies to that account from other group members; this also lets an owner-only group act as a separate conversation. Switching modes retains the allowlist. An empty Selected contacts allowlist behaves like Only me, and rejected messages are ignored silently.
