# Shared agreement

People and agents in a delivery share one agreement. The room shows it as one compact row under the header. The row opens into the rest of the agreement. A person can edit a field, or say the next step in the composer. An agent reads that agreement when a run starts, and changes it only with a field patch.

## Sub-features

- `context-focus` shows the current 眼前这一步 on the compact row. An empty agreement says 还没写眼前这一步.
- `context-expand` opens 眼前这一步, 我们要做, 不能做, 已经定了, and 还没定, then returns to the compact row.
- `context-edit` saves a field from the opened agreement, and another page of the room shows it on its compact row.
- `context-next` turns `下一步：` or `接下来：` said in the composer into the focus and keeps the previous focus. `眼前这一步：` and `当前焦点：` replace the focus. `把眼前这一步改成` replaces it too. `这一步完成了` completes it. Another sentence leaves the agreement alone.
- `context-agent` lets an agent read the focus, and lets that agent's field patch reach another agent.

## How to get to it (user POV)

- Open a delivery. The compact row is under the room header, above the timeline. A room opens on that row.
- Choose the icon button named 写一下 when nothing is written, or 完整约定 when a step is written. Choose the icon button named 收起 to return to the row. Those buttons have no visible words. The `title` is the accessible name, except a written collapsed row, whose `title` is `完整约定 · ` plus the preview. Esc closes an open editor first, then the panel. Esc while a save is in flight leaves the draft open. Esc while an IME composition is active leaves the draft alone. Esc while the wide member rail is open closes that rail and leaves the agreement as it is.
- Choose the icon button named 修改眼前这一步, or 修改 plus the section label. Its `title` is that name. Edit, and choose 保存.
- Send `下一步：…` from the composer.
- Mention an agent. Its reply can read the focus, or carry a field patch.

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
- **Expand.** Click the button named `写一下` on an empty agreement. The focus field is ready to edit, and headings `眼前这一步`, `我们要做`, `不能做`, `已经定了`, and `还没定` are visible. The empty focus reads `还没写`, and the hint reads `聊天里发「下一步：…」也可以改`. Esc closes the editor and leaves the panel open. Esc again, or the button named `收起`, returns to the row. Click the button named `完整约定` on the filled agreement. The same headings are visible and the focus is not in an editor. The button named `收起`, or Esc, returns to the row.
- **Edit.** On the filled agreement, click the button named `完整约定`, then the button named `修改眼前这一步` (its `title` is that name), fill `先写内测公告`, and click `保存`. The row shows that sentence. A second page of the room shows it on its own row. The same path edits `不能做`. The section edit buttons are named `修改` plus the section label.
- **Next step.** Send `下一步：核对内测名单`. The row's focus becomes that sentence. After expanding, `已经定了` also contains the previous focus.
- **Agent.** Send `@claude #读约定`. The reply contains `我看到的眼前这一步：` and the focus. Send `@claude #更新约定`. The card's focus becomes `给内部 20 人发使用说明`, the reply does not show `pupa-context`, and the previous focus is under `已经定了`. A second page shows the new focus. `@reviewer #读约定` replies with that new focus.
- **Proof.** Call `evidence()` on the compact row, the opened agreement, and after a patch. `pupa-verify timeline <delivery id>` shows `context.patched` for the opening step, each edit, chat step, and agent patch, and does not add a timeline row for it.

## Gotchas

- A room always opens on the compact row. The button named `写一下` starts the focus editor; the button named `完整约定` opens the sections for reading. Saving or cancelling an edit leaves the panel open.
- The compact preview is `aria-live="polite"`, outside the action button, so a focus changed by another person, a chat step, or an agent is announced while the row stays collapsed.
- `下一步：` keeps the old focus under 已经定了. Editing the focus in the panel replaces it.
- An agent changes the agreement only when its reply ends with a closed `pupa-context` fence and nothing but blank lines after that fence. A fence with a later sentence stays in the reply and does not change the agreement. A next step written as ordinary prose does not either.
- `#读约定` and `#更新约定` are scripted-mode triggers. They do not exercise a live model.
