import { icon } from "./icons.js";

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children) if (c != null) node.append(c);
  return node;
}

const TRIGGER_LABELS = {
  card_moved_to_list: "When a card is moved to list",
  card_created_in_list: "When a card is created in list",
  card_completed: "When a card is marked complete",
};

const ACTION_LABELS = {
  mark_complete: "Mark card complete",
  mark_incomplete: "Mark card incomplete",
  add_label: "Add label",
  add_checklist: "Add checklist",
  add_comment: "Add comment",
  move_to_list: "Move card to list",
  set_due_days: "Set due date (+days)",
};

function describeRule(rule, board) {
  const listName = (id) => board.lists.find((l) => l.id === id)?.name || "any list";
  const labelName = (id) => {
    const l = board.labels.find((x) => x.id === id);
    return l ? (l.name || l.color) : "label";
  };
  let trig = TRIGGER_LABELS[rule.trigger_type] || rule.trigger_type;
  if (rule.trigger_type !== "card_completed") trig += `: ${rule.trigger_value ? listName(rule.trigger_value) : "any list"}`;
  let act = ACTION_LABELS[rule.action_type] || rule.action_type;
  if (rule.action_type === "add_label") act = `Add label: ${labelName(rule.action_value)}`;
  else if (rule.action_type === "move_to_list") act = `Move to: ${listName(rule.action_value)}`;
  else if (rule.action_type === "add_checklist") act = `Add checklist: ${rule.action_value.split("|")[0] || "Checklist"}`;
  else if (rule.action_type === "add_comment") act = `Post comment: "${rule.action_value.slice(0, 28)}"`;
  else if (rule.action_type === "set_due_days") act = `Set due date in ${rule.action_value || 1} day(s)`;
  return `${trig} -> ${act}`;
}

export function openAutomationsPopover({ anchor, board, api, mutate, openPopover, confirmPopover }) {
  openPopover({
    anchor,
    title: "Board automations",
    width: 372,
    content: (body) => {
      let creating = false;
      let name = "";
      let triggerType = "card_moved_to_list";
      let triggerValue = board.lists[board.lists.length - 1]?.id || "";
      let actionType = "mark_complete";
      let actionValue = "";

      const renderRules = () => {
        body.replaceChildren();
        const rules = board.automations || [];
        if (rules.length) {
          const list = el("div", { className: "automations-list" });
          for (const rule of rules) {
            const toggle = el("input", { type: "checkbox", checked: rule.enabled, className: "label-pick-check" });
            toggle.addEventListener("change", async () => {
              await mutate(() => api("PATCH", `/api/automations/${rule.id}`, { enabled: toggle.checked }));
              renderRules();
            });
            const delBtn = el("button", { type: "button", className: "icon-btn", ariaLabel: "Delete rule" }, icon("trash", 14));
            delBtn.addEventListener("click", () => {
              confirmPopover({
                anchor: delBtn,
                title: "Delete rule?",
                message: `Delete automation "${rule.name}"?`,
                confirmLabel: "Delete",
                onConfirm: () => mutate(() => api("DELETE", `/api/automations/${rule.id}`)),
              });
            });
            list.append(el("div", { className: "auto-rule-card" + (rule.enabled ? "" : " disabled") },
              el("div", { className: "auto-rule-head" },
                toggle,
                el("span", { className: "auto-rule-name", textContent: rule.name }),
                delBtn),
              el("div", { className: "auto-rule-desc", textContent: describeRule(rule, board) })));
          }
          body.append(list);
        } else {
          body.append(el("p", { className: "popover-msg", textContent: "No automation rules yet. Add a rule or start from a quick recipe below." }));
        }

        const doneList = board.lists.find((l) => /^done|conclu/i.test(l.name));
        if (doneList && !rules.some((r) => r.trigger_type === "card_moved_to_list" && r.trigger_value === doneList.id && r.action_type === "mark_complete")) {
          const recipeBtn = el("button", {
            type: "button",
            className: "btn-subtle",
            style: "font-size:12px",
            textContent: `+ Mark complete when moved to "${doneList.name}"`,
          });
          recipeBtn.addEventListener("click", async () => {
            await mutate(() => api("POST", `/api/boards/${board.id}/automations`, {
              name: `Complete on ${doneList.name}`,
              trigger_type: "card_moved_to_list",
              trigger_value: doneList.id,
              action_type: "mark_complete",
              action_value: "",
            }));
            renderRules();
          });
          body.append(recipeBtn);
        }

        const addBtn = el("button", { type: "button", className: "btn-primary", textContent: "Create rule" });
        addBtn.addEventListener("click", () => { creating = true; renderCreate(); });
        body.append(addBtn);
      };

      const renderCreate = () => {
        body.replaceChildren();
        const nameInput = el("input", { type: "text", className: "popover-input", placeholder: "Rule name (e.g. Auto-complete Done)", value: name });
        nameInput.addEventListener("input", () => { name = nameInput.value; });

        const trigWrap = el("div", { className: "menu-list" });
        for (const [k, label] of Object.entries(TRIGGER_LABELS)) {
          const b = el("button", { type: "button", className: "menu-item" + (triggerType === k ? " active-choice" : "") },
            el("span", { textContent: label }),
            triggerType === k ? icon("check", 14) : null);
          b.addEventListener("click", () => {
            triggerType = k;
            if (k === "card_completed") triggerValue = "";
            else if (!triggerValue && board.lists[0]) triggerValue = board.lists[0].id;
            renderCreate();
          });
          trigWrap.append(b);
        }

        let trigListPicker = null;
        if (triggerType !== "card_completed") {
          const row = el("div", { className: "preset-row" });
          for (const l of board.lists) {
            const b = el("button", {
              type: "button",
              className: "preset-btn btn-subtle" + (triggerValue === l.id ? " active" : ""),
              textContent: l.name,
            });
            b.addEventListener("click", () => { triggerValue = l.id; renderCreate(); });
            row.append(b);
          }
          trigListPicker = el("div", { style: "display:flex;flex-direction:column;gap:4px" },
            el("div", { className: "popover-label", textContent: "Target list" }),
            row);
        }

        const actWrap = el("div", { className: "preset-row" });
        for (const [k, label] of Object.entries(ACTION_LABELS)) {
          const b = el("button", {
            type: "button",
            className: "preset-btn btn-subtle" + (actionType === k ? " active" : ""),
            textContent: label,
          });
          b.addEventListener("click", () => {
            actionType = k;
            if (k === "add_label") actionValue = board.labels[0]?.id || "";
            else if (k === "move_to_list") actionValue = board.lists[0]?.id || "";
            else if (k === "set_due_days") actionValue = "3";
            else if (k === "add_checklist") actionValue = "Checklist | Step 1 | Step 2";
            else if (k === "add_comment") actionValue = "";
            else actionValue = "";
            renderCreate();
          });
          actWrap.append(b);
        }

        let actionValEl = null;
        if (actionType === "add_label") {
          const lblRow = el("div", { className: "preset-row" });
          for (const l of board.labels) {
            const b = el("button", {
              type: "button",
              className: "label-pick-color",
              style: `background:${l.color};height:24px;flex:0 0 auto;border:${actionValue === l.id ? "2px solid #fff" : "2px solid transparent"}`,
              textContent: l.name || " ",
            });
            b.addEventListener("click", () => { actionValue = l.id; renderCreate(); });
            lblRow.append(b);
          }
          actionValEl = el("div", { style: "display:flex;flex-direction:column;gap:4px" },
            el("div", { className: "popover-label", textContent: "Label" }), lblRow);
        } else if (actionType === "move_to_list") {
          const listRow = el("div", { className: "preset-row" });
          for (const l of board.lists) {
            const b = el("button", {
              type: "button",
              className: "preset-btn btn-subtle" + (actionValue === l.id ? " active" : ""),
              textContent: l.name,
            });
            b.addEventListener("click", () => { actionValue = l.id; renderCreate(); });
            listRow.append(b);
          }
          actionValEl = el("div", { style: "display:flex;flex-direction:column;gap:4px" },
            el("div", { className: "popover-label", textContent: "Destination list" }), listRow);
        } else if (actionType === "add_checklist") {
          const inp = el("input", { type: "text", className: "popover-input", value: actionValue, placeholder: "Title | Item 1 | Item 2" });
          inp.addEventListener("input", () => { actionValue = inp.value; });
          actionValEl = el("div", { style: "display:flex;flex-direction:column;gap:4px" },
            el("div", { className: "popover-label", textContent: "Checklist & items (separate with |)" }), inp);
        } else if (actionType === "add_comment") {
          const inp = el("input", { type: "text", className: "popover-input", value: actionValue, placeholder: "Comment text..." });
          inp.addEventListener("input", () => { actionValue = inp.value; });
          actionValEl = el("div", { style: "display:flex;flex-direction:column;gap:4px" },
            el("div", { className: "popover-label", textContent: "Comment body" }), inp);
        } else if (actionType === "set_due_days") {
          const inp = el("input", { type: "number", min: "0", max: "365", className: "popover-input", value: actionValue || "3" });
          inp.addEventListener("input", () => { actionValue = inp.value; });
          actionValEl = el("div", { style: "display:flex;flex-direction:column;gap:4px" },
            el("div", { className: "popover-label", textContent: "Days from trigger" }), inp);
        }

        const saveBtn = el("button", { type: "button", className: "btn-primary", textContent: "Save rule" });
        saveBtn.addEventListener("click", async () => {
          const finalName = name.trim() || `${TRIGGER_LABELS[triggerType]}`;
          await mutate(() => api("POST", `/api/boards/${board.id}/automations`, {
            name: finalName,
            trigger_type: triggerType,
            trigger_value: triggerValue,
            action_type: actionType,
            action_value: actionValue,
          }));
          creating = false;
          renderRules();
        });
        const cancelBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Back" });
        cancelBtn.addEventListener("click", () => { creating = false; renderRules(); });

        body.append(
          el("div", { className: "popover-label", textContent: "Rule name" }), nameInput,
          el("div", { className: "popover-label", textContent: "Trigger" }), trigWrap,
          trigListPicker,
          el("div", { className: "popover-label", textContent: "Action" }), actWrap,
          actionValEl,
          el("div", { className: "popover-actions" }, saveBtn, cancelBtn));
        setTimeout(() => nameInput.focus());
      };

      if (creating) renderCreate();
      else renderRules();
    },
  });
}
