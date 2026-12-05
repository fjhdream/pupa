# Shared agreement

People and agents in a delivery share one agreement. The room shows it as one compact row under the header. The row opens into the rest of the agreement. A person can edit a field, or say the next step in the composer. An agent reads that agreement when a run starts, and changes it only with a field patch.

## Sub-features

- `context-focus` shows the current `眼前这一步` on the compact row. Whenever `focus` is empty (even if other fields are filled), the row says `还没写眼前这一步` and its toggle is `写一下`.
- `context-expand` opens `眼前这一步`, `我们要做`, `不能做`, `已经定了`, and `还没定` (plus optional read-only `整理（仅供阅读）：…` when `summary` is set), then returns to the compact row.
- `context-edit` saves a text or list field from the opened agreement, syncing live to another page of the room (`眼前这一步` updates the collapsed compact row; other sections update when expanded), and shows a conflict alert (`约定刚被更新了…`) if another update landed while editing.
- `context-next` turns `下一步：` or `接下来：` said in the composer into the focus (stripping the prefix and trailing punctuation) and keeps the previous focus under `已经定了`. `眼前这一步：`, `当前焦点：`, and `把(眼前这一步|当前焦点)(改成|改为|换成|设为)` replace the focus. `这一步完成了` archives the focus and clears it. Code blocks, inline code, blockquotes, and ordinary sentences leave the agreement alone.
- `context-agent` lets an agent read the agreement when a run starts, and lets a valid terminal `pupa-context` patch reach other pages and later agents (a drifted or invalid patch strips the fence and notes `这次没有改约定。`).

## How to get to it (user POV)

- While creating a delivery in `新建交付`, preview `眼前这一步` live before submitting.
- Open a delivery. The compact row is under the room header, above the timeline. A room always opens collapsed on that row.
- Choose the icon button named `写一下` when `focus` is empty, or `完整约定` when `focus` is written. Choose `收起` to return to the row. Those buttons have no visible words; `title` equals the accessible name, except a written collapsed row (`完整约定 · <preview>`). `Esc` closes an open editor first, then the panel, unless IME composition is active, a save is in flight, or any `dialog[open]`, `:popover-open`, or wide `.member-rail` is open (closing that overlay instead).
- Choose `修改眼前这一步`, or `修改<section label>` (`title` equals that name). Text sections (`眼前这一步`, `我们要做`) use a single `textbox`; list sections (`不能做`, `已经定了`, `还没定`) use item `textbox`es named `<label>，第 <N> 条` with `删除<label>第 <N> 条` (`删除`) and `再加一条`. Save with `保存` or discard with `取消`.
- Send `下一步：…` from the composer.
- Mention an agent. Its reply can read the focus or carry a terminal `pupa-context` field patch.

## Driving it with pupa-verify

Preconditions:

- A room is open. The filled-card steps start from an agreement whose focus is `周五中午前，发布付费功能的内测版`, with three constraints, two decisions, and one open question. Post that before opening the room. `base` is the current value of every field the patches touch. On a new room the goal and the lists are empty, and `focus` is the opening step, which is the title when the brief and the workspace were left empty. The response is 204.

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

- **Opening step.** Open a new delivery. The compact row shows a step summarized from the title, the brief, and the chosen directory's folder name. The button's accessible name is `完整约定`, and its `title` is `完整约定 · ` plus that step. It does not show the server path or `还没写眼前这一步`.
- **Empty.** Clear that step, then choose the button named `收起`, because saving leaves the panel open. The row shows `共享约定`, `还没写眼前这一步`, and the button named `写一下` with `aria-expanded="false"` and `title` `写一下`. It is one line. Headings such as `我们要做` are absent, and there is no text field.
- **Written.** On the filled agreement, the row shows the focus and the button named `完整约定` with `aria-expanded="false"`. It does not show `与此相关` or `另有`.
- **Expand.** Click `写一下` on an empty focus. The panel opens **directly into the `眼前这一步` `<textarea>` editor** (so `还没写` is not rendered while the editor is open), and headings `眼前这一步`, `我们要做`, `不能做`, `已经定了`, and `还没定` plus the hint `聊天里发「下一步：…」也可以改` are visible. Press `Escape` once: the editor closes, the panel stays open, and `还没写` is now visible. Press `Escape` again (or click `收起`) to return to the compact row. Click `完整约定` on a written agreement: the same headings appear in read mode (with saved list items terminated by `。`, empty sections reading `还没有`), and `收起` or `Escape` returns to the row.
- **Edit text, list items, and handle a conflict.** On the filled agreement, click `完整约定`, then `修改眼前这一步`, fill `先写内测公告`, and click `保存`: both pages' compact rows show `先写内测公告`. Click `修改不能做`, fill `card.getByRole("textbox", { name: "不能做，第 2 条" })` with `文案必须是中文，而且要短` (use `再加一条` / `删除` for adding or removing rows), and click `保存`: `文案必须是中文，而且要短。` appears in `card` and (after expanding) on the second page. To test stale conflict handling, open `修改眼前这一步`, change the field, update `focus` concurrently via `POST /api/deliveries/<id>/context`, then click `保存`: `card.getByRole("alert")` shows `约定刚被更新了…` and keeps the draft open until `取消`.
- **Next step.** Send `下一步：核对内测名单`. The `下一步：` prefix is stripped, so `card.locator(".context-compact-text")` becomes `核对内测名单` (not `下一步：核对内测名单`). After expanding, `已经定了` contains the previous focus.
- **Agent.** Send `@claude #读约定`. Wait for the run group to reach `data-state="succeeded"` (it finishes immediately with 0 steps): the reply contains `我看到的眼前这一步：核对内测名单`. Send `@claude #更新约定`: the compact focus on both pages becomes `给内部 20 人发使用说明`, the reply strips the `pupa-context` fence, and `核对内测名单。` appears under `已经定了`. Send `@reviewer #读约定`: it replies with `我看到的眼前这一步：给内部 20 人发使用说明`.
- **Proof.** Call `evidence()` on the compact row, the opened agreement, and after a patch. `pupa-verify timeline <delivery id>` shows `context.patched` for the opening step, each edit, chat step, and agent patch, and does not add a timeline row for it.

## Gotchas

- A room always opens on the compact row. `写一下` opens straight into the focus editor (hiding `还没写` until you press `Esc` or `取消`); `完整约定` opens in read mode. Saving or cancelling leaves the panel open.
- `写一下` and `还没写眼前这一步` depend only on `focus` being empty — they still show after `这一步完成了` even when `goal` or `decisions` have content.
- The compact preview is `aria-live="polite"`, outside the action button, so a focus changed by another person, a chat step, or an agent is announced while the row stays collapsed.
- `下一步：` moves the old focus into `已经定了` (failing the message post with HTTP 400 if `decisions` already has 40 items). Editing `眼前这一步` in the panel replaces it without archiving.
- An agent changes the agreement only when its reply ends with a closed 3-backtick `pupa-context` fence and nothing but blank lines after it. If any touched field changed while the agent ran, or the patch is invalid, Pupa strips the fence, skips `context.patched`, and notes `这次没有改约定。`. A fence with a later sentence stays in the reply and does not change the agreement.
- `#读约定` and `#更新约定` are scripted-mode triggers on `claude-code` only; they finish immediately with 0 steps, so wait on `data-state="succeeded"` rather than `running`. They do not exercise a live model.
