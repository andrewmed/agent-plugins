# whatsapp: measured behavior

## Baileys in Node, without a link, 2026-11-15

Node 26.13.0 on macOS. `@whiskeysockets/baileys@7.0.0-rc13` and `pino@9`, installed with `npm install --ignore-scripts`: 70 packages, 49 MB, 14 s.

Method: a script made a socket with an empty `useMultiFileAuthState` folder and waited for the first `qr` in `connection.update`. It did not request a pairing code and did not link a device.

- `node:sqlite` has FTS5.
- `fetchLatestBaileysVersion()` gave `[2, 3000, 1043857760]` with `isLatest: true`, in 80 ms to 1.8 s.
- `browser: Browsers.macOS('Desktop')`: WhatsApp closed the connection with code 428 ("Connection Terminated") after the client payload. Same result with the default version of the library. With `syncFullHistory: true` and a `Desktop` name, Baileys sends `webSubPlatform: DARWIN` (`lib/Utils/validate-connection.js`).
- `browser: ['Hermes Agent', 'Chrome', '120.0']`: `qr` after 1.0 s.
- `browser: Browsers.macOS('Chrome')`: `qr` after 0.6 s.
- The Baileys default `shouldSyncHistoryMessage` returns `false` for `syncType` `FULL` (`lib/Defaults/index.js`).
- The library default version of rc13 is `[2, 3000, 1035194821]`. With it and `Browsers.macOS('Chrome')`, WhatsApp closed the connection with code 405. The fetched version worked.
- `sendMessage(jid, content, { messageId })` uses the given ID: `lib/Socket/messages-send.js` spreads `options` after its own `generateMessageIDV2`.
- npm 11.20.0.

Not tested: a link, a history sync, a send. These need the phone of the user.

## Checks during the implementation, 2026-11-15

Node 26.13.0, Claude Code 2.1.325, Baileys 7.0.0-rc13 source in `node_modules/@whiskeysockets/baileys/lib`.

- Server acknowledgement of a sent message: Baileys handles the node `CB:ack,class:message` in `handleBadAck` (`Socket/messages-recv.js`). It emits `messages.update` with status `ERROR` only when the node has an `error` attribute. An acknowledgement without an error gives no event. `wa.ts` listens to the node on `sock.ws`.
- Receipts from the recipient: `messages.update` with a status for a direct chat, `message-receipt.update` for a group.
- An edit and a revoke come as `messages.update` from `processMessage` (`Utils/process-message.js`): an edit as `update.message.editedMessage.message`, a revoke as `update.message: null` with `messageStubType` 1.
- `lid-mapping.update` gives one `{ lid, pn }` object. `messaging-history.set` gives `lidPnMappings`.
- `onWhatsApp` takes phone numbers and returns `{ jid, exists }` only for numbers with an account.
- `requestPairingCode` sends `should_show_push_notification: 'true'`: the phone of the number gets a notification. Do not test `link` with a number that is not the number of the user.
- FTS5 in `node:sqlite`: a phrase with no words (`""*`, `"***"*`, `"—"*`) finds nothing and gives no error.
- Lock: `BEGIN EXCLUSIVE` on an empty `lock.db`. A second process gets `database is locked` at once with `busy_timeout = 0`. After `kill -9` of the holder, the lock is free. A `DatabaseSync` object that nothing references is closed by garbage collection, and that releases the lock: keep the object until the release.
- Permission rule: `claude -p` with `allow: ["Bash(node:*)"]` and `ask: ["Bash(node *wa.ts send *)"]`, and a dummy `wa.ts`. `node <dir>/wa.ts chats` ran. `node <dir>/wa.ts send 1` was in `permission_denials`. Not tested in the interactive modes.
- The command line with `HOME` set to a temporary folder, not linked: `chats` printed `sync: failed (not linked. ...)` and exit code 2, in 0.2 s. The folder had mode 0700, `store.db` and `lock.db` mode 0600.

## History receipt and event buffer, 2026-11-15

Baileys 7.0.0-rc13 source in `node_modules/@whiskeysockets/baileys/lib`. Not measured with a real account.

- `handleMessage` (`Socket/messages-recv.js`) sends the delivery receipt and the `hist_sync` receipt before `upsertMessage`. `upsertMessage` (`Socket/chats.js`) downloads and processes the history chunk.
- `processMessage` (`Utils/process-message.js`) emits `creds.update` with `processedHistoryMessages` before the download, for each type except `ON_DEMAND`. After the download it emits `messaging-history.set`. These are the only emitters of the two.
- `upsertMessage` is a buffered function: `messaging-history.set` always goes into the event buffer. The buffer merges the chunks into one event (`Utils/event-buffer.js`). `creds.update` is not buffered.
- `end()` calls `ev.destroy()`, which discards the buffered events without a flush.
- The offline node queue (`Utils/offline-node-processor.js`) handles one node at a time, also after `receivedPendingNotifications`, and stops when the socket closes. A node that it did not start has no receipt.
- `B.makeEventBuffer` is exported. `dev/wa.test.ts` uses it to test the chunk count with the real buffer.
- `WebSocketClient.close()` (`Socket/Client/websocket.js`) calls `socket.close()` before its first `await`, so `isOpen` is false at once. `end()` calls it before its first `await` too. The offline queue checks `isWsOpen` before each node. A receipt sent on a closed `ws` socket does not go out.
- Nothing in `processMessage` after the `messaging-history.set` emit needs the socket. `wa.ts` closes the socket inside that emit.
- `ON_DEMAND` chunks have no `creds.update`, so `trackHistory` does not count them. `wa.ts` does not request them now.
- In the `Syncing` state, `upsertMessage` runs `doAppStateSync` and `processMessage` in one `Promise.all`. `end()` calls `signalRepository.close()` before its first `await`, so a close stops the app state sync. `Syncing` occurs only when `accountSyncCounter` is 0, that is, on the first connection after the link. Peer review, not measured.

## QR link without a scan, 2026-11-16

Node 26.13.1 on macOS, Baileys 7.0.0-rc13, `qrcode-terminal` 0.12.0. `npm view qrcode-terminal`: version 0.12.0, no dependencies.

Method: `HOME=<temporary folder> node wa.ts link`, with no scan. No device was linked.

- WhatsApp gave 6 `qr` strings: the first after less than 1 s, the second 60 s later, each next one 20 s later. 160 s after the first one, Baileys closed the connection with code 408 ("QR refs attempts ended", `lib/Socket/socket.js`). `auth/` stayed empty.
- One QR code is 63 columns and 32 rows with `small: true` (61 modules).
- `(await import('qrcode-terminal')).default` gives the CommonJS module in Node with type stripping.
- With `node_modules/qrcode-terminal` removed, `link` ran `npm ci` (71 packages, 2 s) and then printed the first QR code.

Not tested: a scan with a phone, the 515 restart after a scan, the QR code in an SSH terminal and with a light theme. These need the phone of the user.

## Close code 405 after a failed version fetch, 2026-11-30

Node 26.13.1 on macOS, Baileys 7.0.0-rc13.

Report: on 2026-11-30 at about 09:01, `wa.ts search` in a different session gave `sync: failed (WhatsApp refused the client version (405))`. At 09:55 the same command in that session gave `sync: complete`. Its fetch of `raw.githubusercontent.com` then took 67 ms. The cause of the failure at 09:01 was not recorded.

- `fetchLatestBaileysVersion()` and `fetchLatestWaWebVersion()` (`lib/Utils/generics.js`) do not throw. After a failed fetch they return the library default version with `isLatest: false` and `error`.
- `fetchLatestBaileysVersion()` gave `[2, 3000, 1043857760]`, the same as on 2026-11-15. `fetchLatestWaWebVersion()` gave `[2, 3000, 1056547348]` from `https://web.whatsapp.com/sw.js` in 190 ms.
- With an empty auth folder and `Browsers.macOS('Chrome')`: the two fetched versions gave `qr` after 0.7 s. The library default `[2, 3000, 1035194821]` gave close code 405 after 0.3 s.
- With the linked account and a `globalThis.fetch` that rejects `raw.githubusercontent.com`: `withSync` gave `complete` in 3 s with the version from `sw.js`. With `sw.js` also rejected: `failed (cannot get the WhatsApp Web version from raw.githubusercontent.com or web.whatsapp.com (fetch failed: ENOTFOUND))` in 0.1 s.
- The linked account had no complete sync from 2026-11-22 13:39 to 2026-11-30. The first connection after that got `receivedPendingNotifications` after 117 s. Before it, a sync of 20 s and one of 45 s ended with no `receivedPendingNotifications`. The next sync was complete in 6 s.

Not tested: a real failure of the network or of DNS, and a sandbox that blocks one host.

## Close code 405 with the version from the Baileys repository, 2026-12-01

Node 26.13.1 on macOS, Baileys 7.0.0-rc13.

Report: on 2026-12-01 from about 08:15, each `wa.ts` sync in a different session gave `sync: failed (WhatsApp refused the client version (405))`, in about 70 runs. The last complete sync was 2026-11-30 14:23. On 2026-11-30 the same error came at 09:01, and the sync was complete at 09:55 and 12:32.

- `fetchLatestBaileysVersion()` gave `[2, 3000, 1043857760]` with `isLatest: true` in 67 ms, the same version as on 2026-11-15. `fetchLatestWaWebVersion()` gave `[2, 3000, 1056670190]` in 174 ms.
- With an empty auth folder and `Browsers.macOS('Chrome')`: `[2, 3000, 1043857760]` gave close code 405 ("Connection Failure") after 1.6 s. `[2, 3000, 1056670190]` gave `qr` after 0.5 s.
- With the linked account, `chats --limit 1` gave `sync: failed (WhatsApp refused the client version (405))` while `clientVersion` used the Baileys repository first.

## Media download, 2026-12-02

Node 26.13.1 on macOS, Baileys 7.0.0-rc13 source in `node_modules/@whiskeysockets/baileys/lib`. Not measured with a real account.

From the source:

- `downloadContentFromMessage({ mediaKey, directPath, url }, type, opts)` (`Utils/messages-media.js`) makes the URL as `https://<host><directPath>`. The host is `opts.host`, else the host of `url`, else `mmg.whatsapp.net`. The function adds no `/`, so a `directPath` such as `@other.example/x` gives a URL with the host `other.example`. Without `directPath`, it uses `url`.
- The key for the file comes from `mediaKey` with HKDF and the text `WhatsApp Audio Keys` for the types `audio` and `ptt` (`MEDIA_HKDF_KEY_MAPPING` in `Defaults/index.js`): 16 bytes of IV, 32 bytes of cipher key, 32 bytes of MAC key.
- `downloadEncryptedContent` decrypts with AES-256-CBC. It decrypts only full blocks of 16 bytes, so it drops the 10 bytes of the MAC at the end, and it does not check the MAC or a hash.
- `getHttpStream` calls `fetch` with the header `Origin: https://web.whatsapp.com`, with no credentials, no `redirect` option, no time limit and no abort signal. A response that is not `ok` gives a Boom error with `output.statusCode`, and the URL in its message.
- `sock.updateMediaMessage` (`Socket/messages-send.js`) sends a `server-error` receipt with the original chat JID, `fromMe` and participant, and waits for `messages.media-update` with no time limit.
- `audioMessage` has `url`, `mimetype`, `fileSha256`, `fileLength`, `seconds`, `ptt`, `mediaKey`, `directPath` and `viewOnce` (`WAProto/WAProto.proto`).

Measured, with no network:

- `downloadMediaMessage` (`Utils/messages.js`) asks for a new upload when `error.status` is 404 or 410. With a `globalThis.fetch` that returns HTTP 410, the error had `status` undefined and `output.statusCode` 410, and `reuploadRequest` was not called. Thus this Baileys version does not ask for a new upload after an HTTP error from `getHttpStream`.
- `hkdfSync('sha256', key, Buffer.alloc(0), 'WhatsApp Audio Keys', 112)` of Node gave the same 80 bytes as `getMediaKeys(key, 'audio')` of Baileys.
- Test method in `dev/wa.test.ts`: a `globalThis.fetch` that returns a file encrypted with the keys from `B.getMediaKeys(key, 'audio')`, with a MAC of 10 bytes after it. `wa.downloadAudio` and `B.downloadContentFromMessage` gave the same plain file from it.

Not tested: a download of a real voice message, the response of `mmg.whatsapp.net` to the `fetch` of `wa.ts`, the time that WhatsApp keeps a file, and if a view-once voice message comes to a linked device with its key.

## A close while Baileys handles a message, 2026-12-13

Node 26.13.1 on macOS, Baileys 7.0.0-rc13 and libsignal source in `node_modules`.

Report: a session sent the first message of a new chat on 2026-12-11 at 23:27. The contact answered that evening, as the phone shows. The store never got the answer. It got the next two messages of the contact, on 2026-12-13. The last complete sync before the send was 2026-12-05 10:49. From 23:27 to 00:13, 11 syncs gave `incomplete (20 s limit)`, then one gave `complete`. The next sync, on 2026-12-12 at 12:37, also gave `incomplete (20 s limit)`.

From the source:

- `handleMessage` (`Socket/messages-recv.js`) handles a message node in this order: `decrypt()`, `sendReceipt` (the delivery receipt), `upsertMessage`, which emits `messages.upsert`. For a failed decrypt it sends a retry receipt and an acknowledgement with an error, then `upsertMessage` with a message that has no content.
- `sendReceipt` waits for the write to the socket. `end()` (`Socket/socket.js`) closes the WebSocket, waits for the close, and then calls `ev.destroy()`, which removes the listeners. An event that Baileys emits after that goes to no listener.
- The offline queue (`Utils/offline-node-processor.js`) checks `isWsOpen` only between two nodes. After `end()`, the node in work continues: the decrypt writes the new session state to the auth folder, and `sendReceipt` then throws, because the socket is closed. WhatsApp keeps the message and sends it again at the next connection.
- `upsertMessage` (`Socket/chats.js`) emits `messages.upsert` first. For a protocol message it then calls `processMessage`, which handles a revoke, an edit, a history chunk and an answer of the phone. For an answer of the phone to a placeholder request, `processMessage` (`Utils/process-message.js`) emits the `messages.upsert` of the message 500 ms later, with a timer.
- For a decrypt error with the text `Key used already or never filled`, `handleMessage` sends an acknowledgement with an error and returns: no retry receipt and no event. For each other decrypt error it calls `sendRetryRequest`. With the default `enableRecentMessageCache: true`, `sendRetryRequest` asks the phone for the message 3 s later (`PHONE_REQUEST_DELAY` in `Utils/message-retry-manager.js`), with a timer that stops when the process stops.
- libsignal writes to the console: `Closing session:` with the full session record, also its private keys, on stdout (`session_record.js`), and `Failed to decrypt message with any known session...` on stderr (`session_cipher.js`). A command with `2>/dev/null` hides the second text.

Measured:

- Two parties with the libsignal module of the plugin, with stores in memory. The first party made the session and sent the first message, as the script does for a new chat. The answer of the second party had type 1 (`msg`). The first decrypt of the answer gave the text. The second decrypt of the same answer gave `SessionError: No matching sessions found for message`; libsignal printed the cause `MessageCounterError: Key used already or never filled`. Thus Baileys takes the path with the retry receipt for a message that it decrypted before, not the path with no retry.
- One sync with the linked account, with a wrap of `sock.ev.emit` and listeners on `sock.ws`, 3 hours after the sync before it. 13 offline nodes (3 messages, 8 notifications, 1 receipt) came in 3 ms, 26 ms after `open`. The node `ib` with `offline` and `receivedPendingNotifications` came in the same millisecond as the last node, before Baileys handled a node. The first `messages.upsert` came 114 ms later. The 5 `messages.upsert` events came in 44 ms, 9 to 18 ms apart. Thus `receivedPendingNotifications` does not show that the offline queue is empty.
- With the changed `wa.ts` and the linked account: that sync was `complete`, and the close came 2.05 s after the last message event. A second sync with no offline node was `complete` in 3.5 s, with no wait at the close.
- Test method in `dev/wa.test.ts`: `B.makeEventBuffer` with a function from `createBufferedFunction` that emits `messages.upsert`, as `upsertMessage` does, and a stop function that calls `flush()` and `destroy()`. The message of the stop event is in the store before `destroy()`.

Not measured: which step lost the message of the report. Baileys had a silent logger, and the session ran the commands with `2>/dev/null`. Not tested: a close in a message event while the offline queue of the real account works, because a failure loses a real message; the time that a retry receipt needs; if the phone of a sender sends a message again after two retry receipts with the count 1.
