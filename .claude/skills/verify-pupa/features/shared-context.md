# Shared agreement

People and agents in a delivery share one agreement. The card shows the current focus, and opens into the rest of the agreement. A person can edit a field, or say the next step in the composer. An agent reads that agreement when a run starts, and changes it only with a field patch.

## Sub-features

- `context-focus` shows 眼前这一步, one related line, and a count of what is still folded.
- `context-expand` opens 我们要做, 不能做, 已经定了, and 还没定, then returns to the focus.
- `context-edit` saves a field from the card, and another page of the room shows it.
- `context-next` turns `下一步：` said in the composer into the focus and keeps the previous focus. A sentence without that colon leaves the agreement alone.
- `context-agent` lets an agent read the focus, and lets that agent's field patch reach another agent.

## How to get to it (user POV)

- Open a delivery. The agreement card is above the timeline.
- Choose 查看完整约定, then 收起全文.
- Choose 修改 on the focus or on a section, edit, and choose 保存.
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

- **Opening step.** Open a new delivery. `card` shows `眼前这一步` and a step summarized from the title, the brief, and the chosen directory's folder name. It does not show the server path or `还没有写下眼前这一步`. Clearing that step in the card brings the empty copy back.
- **Collapsed.** On the filled agreement, `card` shows the focus, `与此相关：不能动正式环境`, and `另有 2 条限制、1 个问题未展开`. The button `查看完整约定` has `aria-expanded="false"`.
- **Expand.** Click `查看完整约定`. Headings `我们要做`, `不能做`, `已经定了`, and `还没定` are visible, and the count line is gone. Click `收起全文`. The count line returns and those headings are gone.
- **Edit.** Click `修改眼前这一步`, fill `先写内测公告`, and click `保存`. The card shows that sentence. A second page of the room shows it too. The same path edits `不能做`.
- **Next step.** Send `下一步：核对内测名单`. The card's focus becomes that sentence. After expanding, `已经定了` also contains the previous focus.
- **Agent.** Send `@claude #读约定`. The reply contains `我看到的眼前这一步：` and the focus. Send `@claude #更新约定`. The card's focus becomes `给内部 20 人发使用说明`, the reply does not show `pupa-context`, and the previous focus is under `已经定了`. A second page shows the new focus. `@reviewer #读约定` replies with that new focus.
- **Proof.** Call `evidence()` on the collapsed card, the expanded card, and after a patch. `pupa-verify timeline <delivery id>` shows `context.patched` for each edit, chat step, and agent patch, and does not add a timeline row for it.

## Gotchas

- The count subtracts the related constraint. Three constraints and one shown as 与此相关 read `另有 2 条限制`.
- `下一步：` keeps the old focus under 已经定了. Editing the focus on the card replaces it.
- An agent changes the agreement only when its reply contains a `pupa-context` field patch. A next step written as ordinary prose does not.
- `#读约定` and `#更新约定` are scripted-mode triggers. They do not exercise a live model.
