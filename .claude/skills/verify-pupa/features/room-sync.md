# Room sync

A room shows the same timeline to every page that has it open, for every person in the delivery, and after every reload. A person can leave a room, come back, or lose the connection, and see each event once.

## Sub-features

- `sync-reload` shows the same timeline after a reload of the room's URL.
- `sync-rooms` keeps each delivery's timeline separate, also across back and forward.
- `sync-live` shows a new message on a second page of the same room without a reload.
- `sync-people` shows each person's messages on the other person's page without a reload, under the author's name.
- `sync-reconnect` shows a banner while the connection is down, then shows what was posted meanwhile, once.

## How to get to it (user POV)

- Reload the browser on `/d/<delivery id>`.
- Choose another delivery in the sidebar, then go back.
- Open the same room in a second tab.
- Open the same room as another member of the delivery.
- Lose the connection to the server while a room is open.

## Driving it with pupa-verify

Preconditions:

- A room is open that holds at least one message.
- The switch step needs a second delivery that Operator belongs to, created before the room is opened. The sidebar reads the list when the page loads, so a delivery created later has no link until a reload.
- The people step needs a second person in the room, set up as [the index](./README.md) describes.
- The reconnect step needs scripted mode.

In every step `timeline` is `page.getByRole("log", { name: "交付动态" })`.

- **Reload.** Store `await timeline.textContent()` only after the message under test is visible. Call `page.reload()`, and wait until the log contains that message, not only `Operator 创建了交付`. The replay paints one frame at a time, so the creation line can appear while a later message is still queued. Then the timeline's text equals the stored text.
- **Switch rooms.** Send a message in the first room, then call `page.getByRole("link", { name: /<second title>/ }).click()`. Wait for the second room's `Operator 创建了交付` line, then assert its timeline does not contain the first room's message. `page.goBack()` returns to the first room with its message.
- **Watch from a second page.** Call `const other = await page.context().newPage()` and `other.goto(page.url())`. Send a message on `page`. The timeline on `other` shows it.
- **Watch as another person.** Open the room on `ben`. Operator's timeline shows `Ben 加入了交付`. After you send a message on `page`, its `article` on `ben` contains the author `Operator`. After you send a message on `ben`, its `article` on `page` contains the author `Ben`.
- **Drop the connection.** Call `request.post("/__e2e/drop-streams")` and expect status 204. `page.getByRole("status")` reads `连接已断开，正在重新连接…`.
- **Post while it is down.** Call `request.post("/api/deliveries/<delivery id>/messages", { data: { body } })` and expect status 201. The banner hides within 15 seconds. The timeline shows `body` once and `Operator 创建了交付` once.
- **Proof.** Call `evidence()` on the banner and after it hides, and on both people's pages. `pupa-verify timeline <delivery id>` lists each event once, with `seq` values that count up from 1 by 1.

## Gotchas

- Chrome waits about 3 seconds before it retries a dropped stream. Give the banner's disappearance a timeout of 15 seconds.
- `/__e2e/drop-streams` drops every open room stream on the instance. A second person's page shows the banner too, and then the message posted meanwhile.
- `/__e2e/drop-streams` closes the event sockets only. The composer can still post, and `request.post` still answers 201 while the banner is up. The stream delivers that message after it reconnects. The `request` fixture posts as Operator, because it carries Operator's cookie. A message under test goes through the composer.
