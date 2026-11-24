# Room sync

A room shows the same timeline to every page that has it open, and after every reload. A user can leave a room, come back, or lose the connection, and see each event once.

## Sub-features

- `sync-reload` shows the same timeline after a reload of the room's URL.
- `sync-rooms` keeps each delivery's timeline separate, also across back and forward.
- `sync-live` shows a new message on a second page of the same room without a reload.
- `sync-reconnect` shows a banner while the connection is down, then shows what was posted meanwhile, once.

## How to get to it (user POV)

- Reload the browser on `/d/<delivery id>`.
- Choose another delivery in the sidebar, then go back.
- Open the same room in a second tab.
- Lose the connection to the server while a room is open.

## Driving it with pupa-verify

Preconditions:

- A room is open that holds at least one message.
- The reconnect step needs scripted mode.

In every step `timeline` is `page.getByRole("log", { name: "交付动态" })`.

- **Reload.** Store `await timeline.textContent()`, call `page.reload()`, and wait for `Operator 创建了交付`. The timeline's text equals the stored text.
- **Switch rooms.** With two deliveries, send a message in the first, then call `page.getByRole("link", { name: /<second title>/ }).click()`. The URL is the second room's, and its timeline does not contain the first room's message. `page.goBack()` returns to the first room with its message.
- **Watch from a second page.** Call `const other = await page.context().newPage()` and `other.goto(page.url())`. Send a message on `page`. The timeline on `other` shows it.
- **Drop the connection.** Call `request.post("/__e2e/drop-streams")` and expect status 204. `page.getByRole("status")` reads `连接已断开，正在重新连接…`.
- **Post while it is down.** Call `request.post("/api/deliveries/<delivery id>/messages", { data: { authorId: delivery.ownerId, body } })`. The banner hides within 15 seconds. The timeline shows `body` once and `Operator 创建了交付` once.
- **Proof.** Call `evidence()` on the banner and after it hides. `pupa-verify timeline <delivery id>` lists each event once, with `seq` values that count up from 1 by 1.

## Gotchas

- Chrome waits about 3 seconds before it retries a dropped stream. Give the banner's disappearance a timeout of 15 seconds.
- `/__e2e/drop-streams` exists only on a scripted instance.
- Posting over HTTP is the outage's precondition here, since the page under test is disconnected. A message under test goes through the composer.
- Timestamps come from the stored events, so a reload across a minute boundary does not change the timeline's text.
