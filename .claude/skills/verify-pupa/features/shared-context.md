# Shared agreement

People and agents in a delivery share one agreement. The room shows `共享约定` as the third control in the workbench strip under the header (after `讨论` and `交付文件`, before `交付印本`). Clicking it opens the rest of the agreement. A person can edit a field, or say the next step in the composer. An agent reads that agreement when a run starts, and changes it only with a field patch.

## Sub-features

- `context-focus` keeps the current `眼前这一步` in the collapsed `共享约定` tab (`.context-compact-text.sr-only` for assistive tech and `title="完整约定 · <preview>"` on the toggle button, whose visible text is `共享约定`). Whenever `focus` is empty on an initialized agreement (even if other fields are filled), the preview reads `还没写眼前这一步` and its toggle is `写一下`; before the room's first event arrives (`lastSeq === 0`), the toggle is disabled and named `正在加载共享约定`.
- `context-expand` opens `眼前这一步`, `我们要做`, `不能做`, `已经定了`, and `还没定` (plus optional read-only `整理（仅供阅读）：…` when `summary` is set and no editor is open), then returns to the collapsed strip. Collapsing (`收起`, `讨论`, `交付文件`, or `Esc` on a conflicted editor) keeps an open editor draft: the toggle is then named `继续编辑共享约定`, shows `编辑中`, and reopens the same draft.
- `context-edit` saves a text or list field from the opened agreement, syncing live to another page of the room (`眼前这一步` updates the collapsed tab text/tooltip; other sections update when expanded). If another update lands on the field being edited, an alert `约定刚被更新了，草稿已保留，请先对照最新内容。` appears at once, and the editor offers `对照最新内容` (shows the `最新内容` status) then `保存我的修改`, or `放弃我的修改`.
- `context-next` turns `下一步：` or `接下来：` said in the composer (including after leading `@mentions`, trailing punctuation/whitespace, or `这一步完成了，下一步：…`) into the focus (stripping the prefix and trailing punctuation; ignoring text under 2 or over 500 chars) and keeps the previous focus under `已经定了` unless already there. `眼前这一步：`, `当前焦点：`, and `把(眼前这一步|当前焦点)(改成|改为|换成|设为)` replace the focus. `这一步完成了` (and variants such as `这步做完了` / `完成了这一步`) archives the focus and clears it. Code blocks, indented code, inline code, blockquotes, and ordinary sentences leave the agreement alone.
- `context-agent` lets an agent read the agreement when a run starts, and lets a valid closed 3-backtick `pupa-context` patch at the end of its reply reach other pages and later agents (a drifted patch or a schema-valid patch rejected when applying strips the fence and notes `这次没有改约定。`; a fence-only applied reply becomes `我更新了房间里的约定。`, an accepted no-op becomes `没有要改的约定。`, while malformed JSON, schema-invalid payloads, >20 patches, tilde fences, or 4+-backtick fences stay verbatim with no patch).

## How to get to it (user POV)

- While creating a delivery in `新建交付`, preview `眼前这一步` live before submitting (the title, or the title and brief joined by `。`).
- Open a delivery. `共享约定` sits in the workbench strip under the room header (between `交付文件` and `交付印本`). A room always opens on `讨论` with `共享约定` collapsed.
- Choose the tab button named `写一下` when `focus` is empty, `完整约定` when `focus` is written (`title` equals `写一下` or `完整约定 · <preview>`), or `继续编辑共享约定` when a draft was folded away. Choose `收起`, `讨论`, or `交付文件` to collapse it. `Esc` closes an open editor first, then the panel (on a conflicted editor it collapses the panel and keeps the draft), unless IME composition is active, a save is in flight, or any `dialog[open]`, `:popover-open`, narrow nav drawer (`交付列表`), `.member-rail` (`成员`), or `.artifact-proof` (`文件预览` or the `交付印本` sheet) is open (letting that overlay handle `Esc` instead).
- Choose `修改眼前这一步`, or `修改<section label>` (`title` equals that name). Text sections (`眼前这一步`, `我们要做`) use a single `textbox`; list sections (`不能做`, `已经定了`, `还没定`) use item `textbox`es named `<label>，第 <N> 条` with `删除<label>第 <N> 条` (`删除`) and `再加一条`. Save with `保存` or discard with `取消`; after a conflict, `对照最新内容`, `保存我的修改`, and `放弃我的修改`.
- Send `下一步：…` from the composer.
- Mention an agent. Its reply can read the focus or carry a terminal `pupa-context` field patch.

## Driving it with pupa-verify

Preconditions:

- A room is open. The filled-card steps start from an agreement whose focus is `周五中午前，发布付费功能的内测版`, with three constraints, two decisions, and one open question. Post that before opening the room. `base` is the current value of every field the patches touch (`summary` may be included when a patch sets it). On a new room the goal, the lists, and `summary` are empty, and `focus` is the opening step (the title when the brief was left empty). The response is 204; a stale `base` answers 409 `stale_context`, and a patch that does not apply answers 400 `invalid_request`.

  ```js
  await request.post("/api/deliveries/<delivery id>/context", {
    data: {
      patches: [
        { op: "set", field: "goal", value: "周五中午前，发布付费功能的内测版" },
        { op: "set", field: "focus", value: "周五中午前，发布付费功能的内测版" },
        {
          op: "set-list",
          field: "constraints",
          value: ["不能动正式环境", "文案必须是中文", "不对外公开进度"],
        },
        {
          op: "set-list",
          field: "decisions",
          value: ["只开放给内部 20 人", "入口放在设置页"],
        },
        {
          op: "set-list",
          field: "openQuestions",
          value: ["要不要给内测用户发使用说明"],
        },
      ],
      base: {
        goal: "",
        focus: "<the delivery title>",
        constraints: [],
        decisions: [],
        openQuestions: [],
      },
    },
  });
  ```
- The agent steps need an agent named `Claude`. The second-agent step also needs `Reviewer`.

In every step `card` is `page.getByRole("region", { name: "共享约定" })`.

- **Opening step.** Open a new delivery. `card` holds the opening step summarized from the title and optional brief inside `.context-compact-text.sr-only` (visually hidden on the strip; shown in the tooltip). The button's accessible name is `完整约定`, and its `title` is `完整约定 · ` plus that step. It does not contain `还没写眼前这一步`.
- **Empty.** Clear that step, then choose the button named `收起`, because saving leaves the panel open. `card` contains `共享约定`, `.context-compact-text` reads `还没写眼前这一步`, and the button named `写一下` has `aria-expanded="false"` and `title="写一下"`. Headings such as `我们要做` are absent, and there is no text field.
- **Written.** On the filled agreement, `card` contains the focus (in `.context-compact-text.sr-only` and `title="完整约定 · <focus>"`) and the button named `完整约定` has `aria-expanded="false"`. Clicking `讨论` or `交付文件` also collapses an open agreement. It does not show `与此相关` or `另有`.
- **Expand.** Click `写一下` on an empty focus. The panel opens **directly into the focused `眼前这一步` `<textarea>` editor** (so `还没写` is not rendered while the editor is open), and headings `眼前这一步`, `我们要做`, `不能做`, `已经定了`, and `还没定` are visible. Press `Escape` once: the editor closes, the panel stays open, and `还没写` is now visible. Press `Escape` again (or click `收起`) to return to the compact row. Click `完整约定` on a written agreement: the same headings appear in read mode (with saved list items terminated by `。` and joined into one line per section; empty sections are visually blank, with `还没有` for screen readers only), and `收起` or `Escape` returns to the row.
- **Edit text and list items.** On the filled agreement, click `完整约定`, then `修改眼前这一步`, fill `先写内测公告`, and click `保存`: both pages' compact rows show `先写内测公告`. Click `修改不能做`, fill `card.getByRole("textbox", { name: "不能做，第 2 条" })` with `文案必须是中文，而且要短` (use `再加一条` / `删除` for adding or removing rows), and click `保存`: `文案必须是中文，而且要短。` appears in `card` and (after expanding) on the second page.
- **Folded draft.** Open `修改眼前这一步`, type, then click `讨论`: the toggle is named `继续编辑共享约定` with `aria-expanded="false"` and `card` shows `编辑中`. Click it: the same draft is back in the `眼前这一步` textbox.
- **Conflict.** Open `修改眼前这一步`, change the field, then update `focus` concurrently via `POST /api/deliveries/<id>/context` (204). Without clicking anything, `card.getByRole("alert")` shows `约定刚被更新了，草稿已保留，请先对照最新内容。`, `保存` is replaced by `对照最新内容`, and `取消` by `放弃我的修改`. Click `对照最新内容`: `card.locator(".context-latest")` (`role="status"`, labelled `最新内容`) shows the other value with `请在下方合并修改，保存会替换以上内容。`, and the draft stays. Click `保存我的修改` to overwrite (the editor closes and both pages show the draft), or `放弃我的修改` to drop it.
- **Next step.** Send `下一步：核对内测名单`. The `下一步：` prefix is stripped, so `card.locator(".context-compact-text")` becomes `核对内测名单` (not `下一步：核对内测名单`). After expanding, `已经定了` contains the previous focus. Sending `这一步完成了` clears the focus (`还没写眼前这一步`, toggle `写一下`) and adds the old one to `已经定了`.
- **Agent.** Send `@claude #读约定`. Wait for the run group to reach `data-state="succeeded"` (it finishes immediately with 0 steps): the reply contains `我看到的眼前这一步：核对内测名单`. Send `@claude #更新约定`: the reply reads `我把眼前这一步往后移了。` with the `pupa-context` fence stripped, the compact focus on both pages becomes `给内部 20 人发使用说明`, and `核对内测名单。` appears under `已经定了`. Send `@reviewer #读约定`: it replies with `我看到的眼前这一步：给内部 20 人发使用说明`.
- **Proof.** Call `evidence()` on the compact row, the opened agreement, the conflict alert, and after a patch. `pupa-verify timeline <delivery id>` shows `context.patched` for the opening step, each edit, chat step, and agent patch, and does not add a timeline row for it.

## Gotchas

- A room always opens on the compact row. `写一下` opens straight into the focus editor (hiding `还没写` until you press `Esc` or `取消`); `完整约定` opens in read mode. Saving or cancelling leaves the panel open.
- `写一下` and `还没写眼前这一步` depend only on `focus` being empty — they still show after `这一步完成了` even when `goal` or `decisions` have content.
- Collapsing the panel does not discard an open editor. Until it is saved or cancelled, the toggle is named `继续编辑共享约定` (not `完整约定` or `写一下`) and its `title` drops the focus preview, so close every editor before asserting the compact names.
- The conflict alert appears as soon as the other update reaches the page, not on save. The plain `保存` button is gone while it shows; match `保存` with `exact: true` because `保存我的修改` also contains it.
- The compact preview is `aria-live="polite"`, outside the action button, so a focus changed by another person, a chat step, or an agent is announced while the row stays collapsed.
- `下一步：` moves the old focus into `已经定了` (failing the message post with HTTP 400 if `decisions` already has 40 items). Editing `眼前这一步` in the panel replaces it without archiving.
- `交付印本` does not collapse an open agreement. Its sheet takes `Esc` before the agreement does.
- An agent changes the agreement only when its reply ends with a closed 3-backtick `pupa-context` fence followed by nothing but blank lines or other trailing control fences (`pupa-handoff`, `pupa-check`, `pupa-deliverable`, `pupa-sync`, in any order). If any touched field changed while the agent ran, or a schema-valid patch cannot be applied (such as an out-of-range index or full list), Pupa strips the fence, skips `context.patched`, and notes `这次没有改约定。`. Malformed JSON, schema-invalid payloads, >20 patches, tilde fences, 4+-backtick fences, or a fence with a later sentence stay verbatim in the reply and do not change the agreement.
- `#读约定` and `#更新约定` are scripted-mode triggers on `claude-code` only; they finish immediately with 0 steps, so wait on `data-state="succeeded"` rather than `running`. They do not exercise a live model, and they never produce the `这次没有改约定。`, `我更新了房间里的约定。`, or `没有要改的约定。` replies.
