# Room sync

A room shows the same timeline to every page that has it open, for every person in the delivery, and after every reload. A person can leave a room, come back, or lose the connection, and see each event once.

## Sub-features

- `sync-reload` shows the same timeline after a reload of the room's URL.
- `sync-rooms` keeps each delivery's timeline separate, also across back and forward.
- `sync-live` shows a new message on a second page of the same room without a reload (and shows a `新消息` button when scrolled up instead of yanking the viewport).
- `sync-people` shows each person's messages on the other person's page without a reload, under the author's name (consecutive messages by the same author within 5 minutes collapse the repeated author header with `data-continued="true"`).
- `sync-reconnect` shows a banner while the connection is down, then shows what was posted meanwhile, once.
- `sync-skew` shows `Pupa 已经更新` (`刷新页面`) on a `426 client_outdated` API response, `Pupa 已更新，刷新页面后才能看到全部内容。` (`data-stale="true"`) on an unrecognized event envelope, and `收到了无法识别的更新，实时同步已停止。请刷新页面。` (`data-connection="broken"`) on a malformed SSE frame.

## How to get to it (user POV)

- Reload the browser on `/d/<delivery id>`.
- Choose another delivery in the sidebar, then go back.
- Open the same room in a second tab.
- Open the same room as another member of the delivery.
- Lose the connection to the server while a room is open.

## Driving it with pupa-verify

Preconditions:

- A room is open that holds at least one message.
- The switch step needs a second delivery in the **same team** that Operator belongs to, created before the room is opened (deliveries created through the `新建交付` dialog update the sidebar immediately, while out-of-band HTTP creations need a reload).
- The people step needs a second person in the room, set up as [the index](./README.md) describes.
- The reconnect step needs scripted mode.

In every step `timeline` is `page.getByRole("log", { name: "交付动态" })` and `nav` is `page.getByRole("navigation", { name: "交付" })`.

- **Reload.** Store `await timeline.textContent()` only after the message under test is visible. Call `page.reload()`, and wait until the log contains that message, not only `Operator 创建了交付`. The server streams replay events frame by frame and the client flushes them on `requestAnimationFrame`, so the creation line can appear before later messages arrive. Then the timeline's text equals the stored text.
- **Switch rooms across back and forward.** Send a message in the first room, then click `nav.getByRole("link", { name: /<second title>/ })`. Wait for the second room's `Operator 创建了交付` line, send a message there, and assert its timeline does not contain the first room's message. `page.goBack()` returns to the first room with only the first room's message; `page.goForward()` returns to the second room with only the second room's message.
- **Watch from a second page.** Call `const other = await page.context().newPage()` and `other.goto(page.url())`. Send a message on `page`. The timeline on `other` shows it.
- **Watch as another person.** Invite and join `ben` after earlier Operator messages so `Ben 加入了交付` resets the 5-minute `data-continued` grouping (`member.joined` is appended as soon as `signup`/`accept` completes, before `ben.goto`). Operator's timeline shows `Ben 加入了交付`. Send a message on `page`: its `article` on `ben` has `data-continued="false"` and contains the author `Operator`. Send a message on `ben`: its `article` on `page` contains the author `Ben`.
- **Drop the connection.** Call `request.post("/__e2e/drop-streams")` and expect status 204. `page.getByRole("status")` has `data-connection="reconnecting"` and reads `连接已断开，正在重新连接…`.
- **Post while it is down.** Call `request.post("/api/deliveries/<delivery id>/messages", { data: { body } })` (simulating an out-of-band post during the outage) and expect status 201. The banner hides within 15 seconds. The timeline shows `body` once and `Operator 创建了交付` once.
- **Check outdated client screen (client mock).** On a fresh page, route `**/api/session` to HTTP 426 `{ error: { code: "client_outdated", message: "Outdated" } }` and call `goto("/")`. `getByRole("region", { name: "Pupa 已经更新" })` and button `刷新页面` are visible. Unroute and click `刷新页面` to recover.
- **Proof.** Call `evidence()` on the banner and after it hides, and on both people's pages. `pupa-verify timeline <delivery id>` lists each event once, with `seq` values that count up from 1 by 1.

## Gotchas

- Consecutive messages from the same author within 5 minutes with no intervening join, run, or recovery card set `data-continued="true"` and omit the author header. If Operator already sent a message before `sync-people`, invite `ben` right before `sync-people` (or have `ben` post first) so Operator's message renders `Operator` in its header.
- Chrome waits about 3 seconds before retrying a dropped SSE socket while `EventSource` stays `CONNECTING`; if `EventSource` enters `CLOSED`, the client runs its own exponential backoff (500 ms up to 8 s). Give the banner's disappearance a timeout of 15 seconds.
- `/__e2e/drop-streams` drops every open room stream on the instance. A second person's page shows the banner too, and then the message posted meanwhile.
- `/__e2e/drop-streams` closes the event sockets only. The composer can still post, and `request.post` still answers 201 while the banner is up; the stream delivers that message after it reconnects. The `request` fixture posts as Operator because it carries Operator's cookie.
- Opening too many concurrent room streams from one browser context hits the server stream cap (16 per session, 64 per account -> 429). Close temporary tabs when done.
