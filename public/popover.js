import { icon } from "./icons.js";

let currentPopover = null;

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children) if (c != null) node.append(c);
  return node;
}

export function isPopoverOpen() {
  return currentPopover !== null;
}

export function closePopover() {
  if (!currentPopover) return;
  const { node, onClose, cleanup } = currentPopover;
  currentPopover = null;
  cleanup();
  node.remove();
  if (onClose) onClose();
}

export function openPopover({ anchor, title, content, width = 304, onClose }) {
  closePopover();
  const root = document.getElementById("popover-root");
  const closeBtn = el("button", { type: "button", className: "popover-close", ariaLabel: "Close" }, icon("close", 14));
  closeBtn.addEventListener("click", () => closePopover());

  const header = el("div", { className: "popover-head" }, el("span", { className: "popover-title", textContent: title }), closeBtn);
  const body = el("div", { className: "popover-body" });
  if (typeof content === "function") content(body);
  else if (content) body.append(content);

  const node = el("div", { className: "popover", style: `width: ${width}px` }, header, body);
  root.append(node);

  const position = () => {
    const pad = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = anchor ? anchor.getBoundingClientRect() : { left: vw / 2 - width / 2, right: vw / 2 + width / 2, top: 64, bottom: 64 };
    const popRect = node.getBoundingClientRect();
    let left = rect.left;
    if (left + popRect.width > vw - pad) left = Math.max(pad, vw - popRect.width - pad);
    if (left < pad) left = pad;
    let top = rect.bottom + 6;
    if (top + popRect.height > vh - pad) {
      const above = rect.top - popRect.height - 6;
      top = above >= pad ? above : Math.max(pad, vh - popRect.height - pad);
    }
    node.style.left = `${Math.round(left)}px`;
    node.style.top = `${Math.round(top)}px`;
  };
  position();
  requestAnimationFrame(position);

  const onDown = (e) => {
    if (node.contains(e.target)) return;
    if (anchor && anchor.contains(e.target)) return;
    closePopover();
  };
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      closePopover();
    }
  };
  const onResize = () => position();

  setTimeout(() => {
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
  }, 0);

  const cleanup = () => {
    document.removeEventListener("pointerdown", onDown, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", onResize);
  };

  currentPopover = { node, onClose, cleanup };
  return { node, body, reposition: position, close: closePopover };
}

export function confirmPopover({ anchor, title, message, confirmLabel = "Delete", danger = true, onConfirm }) {
  return openPopover({
    anchor,
    title,
    width: 296,
    content: (body) => {
      const msg = el("p", { className: "popover-msg", textContent: message });
      const cancel = el("button", { type: "button", className: "btn-subtle", textContent: "Cancel" });
      cancel.addEventListener("click", closePopover);
      const ok = el("button", { type: "button", className: danger ? "btn-danger" : "btn-primary", textContent: confirmLabel });
      ok.addEventListener("click", async () => {
        ok.disabled = true;
        closePopover();
        await onConfirm();
      });
      body.append(msg, el("div", { className: "popover-actions" }, ok, cancel));
    },
  });
}
