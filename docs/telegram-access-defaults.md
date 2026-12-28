# Telegram access defaults

Newly connected Telegram bots start with allowlists for both private chats and groups. The configured `allowedUsers` seed both lists and retain command permission. An empty list denies access. Opening group access must be an explicit operator choice.

While the private allowlist is empty, any direct message gets a local reply with the sender’s numeric Telegram User ID and [setup instructions](access-modes.md). This reply grants no access and runs no command or model. Groups, unknown senders after the private list is populated, and unavailable or invalid policies never trigger this reply.

Existing saved access policies are not overwritten by this default. The backwards-compatible startup migration is unchanged for legacy bot records. Newly saved Telegram identities carry a durable `senderAccessDefault: 'allowlist'` marker so an interrupted bind (config saved before the workspace policy) recovers to the safe default on restart. Operators upgrading existing bots should review both private and group access settings; a previously saved open group policy remains open until changed explicitly.

This is a sender admission default, not an OS sandbox. Permitted users still have the capabilities of the selected host/session permission preset.
