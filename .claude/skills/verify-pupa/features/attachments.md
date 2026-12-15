# Chat attachments

A person in a delivery can attach images, PDFs, audio, video, or text files to a message by picking files, pasting, or dragging and dropping onto the composer, send them with text or on their own, inspect sent images in a lightbox, reuse (`再次引用`) an earlier attachment without re-uploading, or promote it into `交付文件` (`收录为交付文件`). Agents whose runner or model cannot take an attached modality refuse mentions while those attachments are present.

## Sub-features

- `attach-add` uploads up to 10 attachments per message across images (JPEG/PNG/GIF/WebP, 10 MB), PDF (20 MB), audio (WAV/MP3/OGG/M4A/FLAC/AAC/WebM, 20 MB), video (MP4/WebM/MOV, 20 MB), and text (TXT/Markdown/CSV/JSON, 2 MB). Images render in `.attach-tray` as `.thumb-wrap` (`.thumb[data-status="uploading|ready|failed"]`, remove button `移除图片「<name>」`); non-image files render as `.draft-file[data-status]` with a modality badge and remove button `移除文件「<name>」`. Failed uploads show `上传失败` in their own `role="alert"` with `重试` (`aria-label="重试上传「<name>」"`).
- `attach-validate` rejects unsupported file types (such as `.zip`, `不是现在能添加的格式`), oversized files, or more than 10 attachments in the composer's `role="alert"` client-side; server-side upload rejections (such as mismatched magic bytes: 400 for type, 413 for size) leave a `failed` item in the tray with its own `role="alert"`.
- `attach-send` enables `发送` for an attachment-only message (empty text, at least one ready attachment, queues no run) and sends attachments together with text and mentions.
- `attach-lightbox` displays sent images as clickable `.msg-thumb` thumbnails under the message and opens a modal lightbox (`dialog` named after the image caption, trapping `Tab`/`Shift+Tab` focus and returning focus to the thumbnail on close) with wrapping `上一张` / `下一张`, `关闭`, backdrop click, and `Escape`. Non-image attachments render `.msg-file` cards with `下载` (plus inline audio/video players where supported).
- `attach-reuse-promote` shows `再次引用` (`title="再次引用 <name>"`, adding the attachment back to the draft tray with badge `引用` so it sends without re-uploading) and `收录为交付文件` (`title="将 <name> 收录为交付文件"`, promoting the chat attachment to a versioned room artifact and switching to `已收录 v<N>`) on each sent attachment card.
- `attach-block` disables `发送` client-side (and refuses on submit with 409 `program_not_ready`) when a message's attachments exceed a mentioned agent's supported modalities or inline byte cap — for example `Composer 2.5` blocks images and all other modalities, `Claude Code` supports `image`/`pdf`/`text` and blocks `audio`/`video`, `Codex` natively supports `image` only, and `Antigravity CLI` supports `image`/`pdf`/`video`/`text` (plus `audio` on Gemini models). On submit, the server also refuses with 409 `program_not_ready` (`没有发出去：<hint>`) when an attachment mentions an offline machine during its disconnect grace window or a machine older than contract `1.6.0` (images) / `2.2.0` (multimodal).

## How to get to it (user POV)

- Choose the file button `添加文件（图片、PDF、音频、视频、文本），也可以粘贴或拖入` next to `消息`, paste a file into `消息`, or drag files onto the composer (which shows `放到这条消息里`).
- Click any image thumbnail on a sent message in the timeline to open the lightbox, or use `再次引用` / `收录为交付文件` / `下载` on an attachment card.

## Driving it with pupa-verify

Preconditions:

- A room is open on `page` (add server agent `Claude` `@claude` to test multimodal modality blocking with an audio/video file).
- Prepare at least two valid PNG buffers (real PNG bytes, e.g. from `page.screenshot({ clip: ... })`, since the server validates magic bytes), one small valid text file (`notes.txt`), one unsupported file (`archive.zip`, `application/zip`), and one minimal valid WAV buffer (44-byte RIFF/WAVE header) for modality blocking.

In every step `composer` is `page.getByRole("textbox", { name: "消息" })`, `send` is `page.getByRole("button", { name: "发送" })`, `tray` is `page.locator(".attach-tray")`, and `timeline` is `page.getByRole("log", { name: "交付动态" })`.

- **Reject an unsupported type and a server upload failure.** Call `page.locator('.composer input[type="file"]').setInputFiles({ name: "archive.zip", mimeType: "application/zip", buffer: Buffer.from("PK\x03\x04") })`. `page.locator(".composer").getByRole("alert")` contains `不是现在能添加的格式`, and `tray` is absent. Attaching fake PNG bytes (`name: "bad.png", mimeType: "image/png", buffer: Buffer.from("not png")`) passes client checks and fails server magic-byte validation, leaving `.thumb[data-status="failed"]` with `重试上传「bad.png」` and `移除图片「bad.png」`; remove it before continuing.
- **Upload and remove an image and a text file.** Attach `one.png`: `tray.locator('.thumb[data-status="ready"]')` has count 1 and `send` enables even with empty `composer`. Click `tray.getByRole("button", { name: "移除图片「one.png」" })`: count drops to 0 and `send` disables. Attach `notes.txt` (`text/plain`): `tray.locator('.draft-file[data-status="ready"]')` has count 1; click `tray.getByRole("button", { name: "移除文件「notes.txt」" })` to clear it.
- **Send an attachment-only message.** Attach two PNGs (`a.png`, `b.png`) and `notes.txt`. Wait for 2 ready `.thumb`s and 1 ready `.draft-file`, call `evidence("01-attach-tray")`, and click `send`. The newest `timeline.locator('article[data-author="human"]')` shows `.msg-thumb` buttons `a.png` and `b.png` plus the `notes.txt` card (`下载`), and no run group is created.
- **Open, navigate, and trap focus in the lightbox.** Click `timeline.getByRole("button", { name: "a.png" })`. `lightbox = page.getByRole("dialog", { name: "a.png" })` opens. Click `lightbox.getByRole("button", { name: "下一张" })`; the dialog name becomes `b.png`. Pressing `Tab` cycles focus strictly inside the dialog. Call `evidence("02-lightbox")`. Click `page.getByRole("button", { name: "关闭" })`: `page.getByRole("dialog")` has count 0 and focus returns to `a.png`. Reopen and close via `Escape` or clicking `.lightbox-backdrop`.
- **Reuse and promote a sent attachment.** On the `notes.txt` card, click `getByTitle("再次引用 notes.txt")`: `tray.locator('.draft-file[data-status="ready"]')` appears with `引用` and `send` enables; remove it. Click `getByTitle("将 notes.txt 收录为交付文件")`: the button switches to `已收录 v1` and `timeline` appends `article[aria-label="产物 notes.txt"]`.
- **Block an unsupported modality.** In a room with server agent `Claude` (`@claude`), attach a minimal valid WAV file (`clip.wav`, `audio/wav`) and fill `composer` with `@claude 听一下`. `send` stays disabled, `page.locator(".composer").getByRole("alert")` contains `「Claude」不支持音频`, and `request.post("/api/deliveries/<id>/messages", { data: { body: "@claude 听一下", images: [wavId] } })` answers 409 `program_not_ready`.
- **Proof.** Call `evidence()` on the ready attachment tray, on the open lightbox, and after promoting to `已收录 v1`. Inspect `.verify/<run>/artifacts/timelines/<delivery id>.jsonl` (written by `pupa-verify timeline <delivery id>`) to confirm the stored `message.posted` event includes the bound `images` entries (`{ id, name, mediaType, bytes }`) and promotion appends `artifact.published`; `pupa-verify timeline` stdout summarizes only the text body.

## Gotchas

- Scope the file input to `.composer input[type="file"]` (not bare `input[type="file"]`), because `房间产物` (`ArtifactPanel`) also mounts a hidden file input inside the room.
- Plain text files (`.txt`, `.md`, `.csv`, `.json`) are supported chat attachments; use an unsupported format such as `.zip` to test client-side rejection.
- Once a failed item sits in the tray, it renders its own `role="alert"`, so an unscoped `page.getByRole("alert")` can match several elements. Scope to `.composer` or `.attach-tray`.
- `发送` stays disabled while any attachment is `uploading` or `failed`. Wait for `data-status="ready"` before clicking `发送`.
- Text-only mentions of an offline machine agent succeed during the disconnect grace window, while attachment mentions are refused by the server with 409 `program_not_ready` (`发送` stays enabled client-side during grace or on an old machine contract, and the composer alert shows `没有发出去：<hint>` after submit).
