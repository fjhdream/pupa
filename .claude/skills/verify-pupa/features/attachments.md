# Image attachments

A person in a delivery can attach images to a message by picking files, pasting, or dragging and dropping onto the composer, send them with text or on their own, and inspect sent images in a lightbox. Agents that cannot see images refuse mentions while images are attached.

## Sub-features

- `attach-add` uploads JPEG, PNG, GIF, or WebP images (up to 10 per message, 10 MB each) into the draft tray, showing `上传中`, ready thumbnails, or `失败` with `再试一次`, and lets the user remove an item with `去掉这张图片`.
- `attach-validate` rejects unsupported file types, oversized files, or more than 10 images in the composer's `role="alert"`.
- `attach-send` enables `发送` for an image-only message (empty text, at least one ready image, queues no run) and sends images together with text and mentions.
- `attach-lightbox` displays attached images as clickable thumbnails under the message and opens a modal lightbox with `上一张`, `下一张`, `关闭`, and `Escape`.
- `attach-block` disables `发送` and refuses the request with 409 `program_not_ready` when an image message mentions an agent that cannot take images (any Antigravity CLI agent, non-vision models such as `Composer 2.5` or Gemini models, an offline machine even during its disconnect grace window, or a machine older than contract 1.6.0).

## How to get to it (user POV)

- Choose the image button `添加图片，也可以粘贴或拖入` next to `消息`, paste an image into `消息`, or drag image files onto the composer (which shows `放到这条消息里`).
- Click any image thumbnail on a sent message in the timeline to open the lightbox.

## Driving it with pupa-verify

Preconditions:

- A room is open on `page`.
- Prepare at least two valid PNG buffers (at least `160×120` pixels so the lightbox controls do not overlap; see Gotchas) and one non-image buffer (`.txt`).

In every step `composer` is `page.getByRole("textbox", { name: "消息" })`, `send` is `page.getByRole("button", { name: "发送" })`, `tray` is `page.locator(".attach-tray")`, and `timeline` is `page.getByRole("log", { name: "交付动态" })`.

- **Reject a non-image.** Call `page.locator('input[type="file"]').setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("hello") })`. `page.getByRole("alert")` contains `不是现在能添加的格式`, and `tray.locator(".thumb")` has count 0.
- **Upload and remove.** Call `page.locator('input[type="file"]').setInputFiles({ name: "one.png", mimeType: "image/png", buffer: pngA })`. `tray.locator('.thumb[data-status="ready"]')` has count 1, and `send` becomes enabled even while `composer` is empty. Click `tray.getByRole("button", { name: "去掉这张图片" })`. `tray.locator(".thumb")` has count 0, and `send` returns to disabled.
- **Send an image-only message.** Attach two PNGs (`a.png`, `b.png`). Wait for `tray.locator('.thumb[data-status="ready"]')` count 2, call `evidence("01-attach-tray")`, and click `send`. The newest `timeline.locator('article[data-author="human"]')` has 2 `.msg-thumb` buttons, and no run group is created.
- **Open and navigate the lightbox.** Click the first `.msg-thumb`. `lightbox = page.getByRole("dialog")` opens and shows `a.png`. Click `lightbox.getByRole("button", { name: "下一张" })`; `lightbox` now shows `b.png`. Call `evidence("02-lightbox")`. Close with `lightbox.locator(".lightbox-close").click()` or `page.keyboard.press("Escape")`; `page.getByRole("dialog")` has count 0.
- **Block an image-incompatible mention.** In a room with an Antigravity CLI agent (for example `@antigravity`, started via `pupa-verify machine --ready antigravity`), attach a ready PNG and fill `composer` with `@antigravity 看这张图`. `send` stays disabled, `page.getByRole("alert")` explains that Antigravity CLI does not support image messages, and `request.post("/api/deliveries/<id>/messages", { data: { body: "@antigravity 看这张图", images: [imageId] } })` answers 409 `program_not_ready`.
- **Proof.** Call `evidence()` on the ready attachment tray, on the timeline thumbnails, and on the open lightbox. Inspect `.verify/<run>/artifacts/timelines/<delivery id>.jsonl` (written by `pupa-verify timeline <delivery id>`) to confirm the stored `message.posted` event includes the bound `images` entries; `pupa-verify timeline` stdout summarizes only the text body.

## Gotchas

- The lightbox renders two buttons with `aria-label="关闭"`: the backdrop (`.lightbox-backdrop`) and the close icon (`.lightbox-close`). Unscoped `lightbox.getByRole("button", { name: "关闭" })` hits Playwright strict mode; use `lightbox.locator(".lightbox-close")` or `Escape`.
- Use images at least `120×120` px when clicking `.lightbox-close` in a multi-image lightbox: on tiny `1×1` test images, `.lightbox-next` overlaps `.lightbox-close` and intercepts pointer clicks (`Escape` still closes it).
- `发送` stays disabled while any attachment is `uploading` or `failed`. Wait for `data-status="ready"` before clicking `发送`.
- Text-only mentions of an offline machine agent succeed during the disconnect grace window, but image mentions block immediately once the machine is offline.
