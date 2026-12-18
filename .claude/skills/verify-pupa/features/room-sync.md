# Room sync

A room shows the same timeline to every page that has it open, for every person in the delivery, and after every reload. A person can leave a room, come back, or lose the connection, and see each event once.

## Sub-features

- `sync-reload` shows the same timeline after a reload of the room's URL. Long rooms replay paged history (`message.ref` / `step.ref` placeholders rendering `正在加载消息…` / `消息加载失败，重试` on demand) and virtualize the timeline once it holds more than 32 entries (`Home`/`End` jump to top/bottom on the focused timeline).
- `sync-rooms` keeps each delivery's timeline separate, also across back and forward. The two most recently left rooms stay warm for 60 seconds (unless `lastSeq > 256`) and resume from their cursor. Hidden tabs pause their event stream on `visibilitychange` and resume it from the last applied event when visible again; after 60 seconds hidden the timeline drops its rows (keeping its height and scroll position) and refills them on return.
- `sync-live` shows a new message on a second page of the same room without a reload (and shows a `新消息` button when scrolled up instead of yanking the viewport).
- `sync-scroll` keeps mouse-wheel scrolling inside the `交付动态` log at any viewport size: the log scrolls and the page itself never overflows.
- `sync-people` shows each person's messages on the other person's page without a reload, under the author's name (consecutive messages by the same author within 5 minutes collapse the repeated author header with `data-continued="true"`).
- `sync-reconnect` shows a transient inline indicator (`连接已断开，正在重新连接…`, escalating to `.banner` with `复制诊断` after 3 failures or 15 seconds) while the stream is down, then delivers what was posted meanwhile once and refreshes sidebar review statuses.
- `sync-offline` shows `.banner` `网络已断开，发送会失败。` whenever the browser goes offline, overriding reconnecting/stale/broken banners, and clears on `online`.
- `sync-skew` shows `Pupa 已经更新` (`刷新页面`) on a `426 client_outdated` API response, `Pupa 已更新，刷新页面后才能看到全部内容。` (`data-stale="true"`) on an unrecognized event envelope, and `收到了无法识别的更新，实时同步已停止。请刷新页面。` (`data-connection="broken"` with `复制诊断`) on a malformed SSE frame.

## How to get to it (user POV)

- Reload the browser on `/d/<delivery id>`.
- Choose another delivery in the sidebar, then go back.
- Open the same room in a second tab.
- Open the same room as another member of the delivery.
- Scroll the timeline with the mouse wheel, or focus it and press `Home` / `End`.
- Switch to another tab, then come back.
- Lose the connection to the server while a room is open.

## Driving it with pupa-verify

Preconditions:

- A room is open that holds at least one message.
- The switch step needs a second delivery in the **same team** that Operator belongs to, created before the room is opened (deliveries created through the `新建交付` dialog update the sidebar immediately, while out-of-band HTTP creations need a reload).
- The people step needs a second person in the room, set up as [the index](./README.md) describes.
- The reconnect step needs scripted mode.

In every step `timeline` is `page.getByRole("log", { name: "交付动态" })` and `nav` is `page.getByRole("navigation", { name: "交付" })`.

- **Reload.** In a small room (`<= 32` entries so virtualization does not hide earlier rows), store `await timeline.textContent()` after the message under test is visible. Call `page.reload()`, wait until the log contains that message, and verify the timeline's text equals the stored text. (In rooms with `> 32` entries, offscreen rows are virtualized out of the DOM and messages older than the trailing page render `正在加载消息…` until fetched; `pupa-verify snapshot /d/<id>` waits on `.timeline[data-last-seq]:not([data-last-seq="0"])` so it works at any length.)
- **Switch rooms across back and forward.** Send a message in the first room, then click `nav.getByRole("link", { name: /<second title>/ })`. Wait for the second room's `Operator 创建了交付` line, send a message there, and assert its timeline does not contain the first room's message. `page.goBack()` returns to the first room with only the first room's message; `page.goForward()` returns to the second room with only the second room's message.
- **Watch from a second page.** Call `const other = await page.context().newPage()` and `other.goto(page.url())`. Send a message on `page`. The timeline on `other` shows it.
- **Watch as another person.** Invite and join `ben` after earlier Operator messages so `Ben 加入了交付` resets the 5-minute `data-continued` grouping (`member.joined` is appended as soon as `signup`/`accept` completes, before `ben.goto`). Operator's timeline shows `Ben 加入了交付`. Send a message on `page`: its `article` on `ben` has `data-continued="false"` and contains the author `Operator`. Send a message on `ben`: its `article` on `page` contains the author `Ben`.
- **Drop the connection.** Call `request.post("/__e2e/drop-streams", { data: {} })` and expect status 204. Locate the banner with `page.locator("[role=status][data-connection]")` (not unscoped `getByRole("status")`, which collides with header review badges and loading placeholders): it has `data-connection="reconnecting"` and contains `连接已断开，正在重新连接…` (as `.banner-brief` at first, in the row of room controls under the header, escalating to `.banner` with `复制诊断` after 3 consecutive failures or 15 seconds).
- **Post while it is down.** Call `request.post("/api/deliveries/<delivery id>/messages", { data: { body } })` (simulating an out-of-band post during the outage) and expect status 201. The banner hides within 15 seconds. The timeline shows `body` once and `Operator 创建了交付` once.
- **Simulate browser offline.** Call `await context.setOffline(true)` and then `page.evaluate('window.dispatchEvent(new Event("offline"))')`: `page.locator(".banner")` shows `网络已断开，发送会失败。`. Call `await context.setOffline(false)` to clear it.
- **Scroll with the wheel.** In a room whose content overflows (post a long message over HTTP), call `timeline.press("End")`, `timeline.hover()`, and `page.mouse.wheel(0, -240)`. The log's `scrollTop` decreases and `document.documentElement` has `scrollHeight - clientHeight === 0`.
- **See new messages while scrolled up.** With the log scrolled up, post a message over HTTP. `page.getByRole("button", { name: "新消息" })` appears and the viewport stays put; clicking it brings the new message into view. `timeline.press("Home")` brings the first row into view and `timeline.press("End")` the last.
- **Check outdated client screen (client mock).** On a fresh page, route `**/api/session` to HTTP 426 `{ error: { code: "client_outdated", message: "Outdated" } }` and call `goto("/")`. `getByRole("region", { name: "Pupa 已经更新" })` (text `请刷新页面以使用新版本。`) and button `刷新页面` are visible. Unroute and click `刷新页面` to recover.
- **Proof.** Call `evidence()` on the banner and after it hides, and on both people's pages. `pupa-verify timeline <delivery id>` lists each event once, with `seq` values that count up from 1 by 1.

## Gotchas

- Consecutive messages from the same author within 5 minutes with no intervening join, run group, recovery card, artifact card, acceptance, edition milestone, reopened, or check line set `data-continued="true"` and omit the author header. If Operator already sent a message before `sync-people`, invite `ben` right before `sync-people` (or have `ben` post first) so Operator's message renders `Operator` in its header.
- Chrome waits about 3 seconds before retrying a dropped SSE socket while `EventSource` stays `CONNECTING`; if `EventSource` enters `CLOSED`, the client runs its own exponential backoff (500 ms up to 8 s). Give the banner's disappearance a timeout of 15 seconds.
- `/__e2e/drop-streams` drops every open room stream on the instance. A second person's page shows the banner too, and then the message posted meanwhile.
- `/__e2e/drop-streams` closes the event sockets only. The composer can still post, and `request.post` still answers 201 while the banner is up; the stream delivers that message after it reconnects. The `request` fixture posts as Operator because it carries Operator's cookie.
- Going offline can also drop the room stream, so after `setOffline(false)` the reconnecting indicator can show briefly before the room is live again.
- Opening too many concurrent room streams hits the server stream cap (16 per session, 64 per account, 2000 per instance -> 429 `too_many_attempts`). Close temporary tabs when done.
- A hidden tab's timeline is empty after 60 seconds (by design). Test hidden-tab behavior with `page.clock` and a faked `document.hidden` plus a dispatched `visibilitychange`.
