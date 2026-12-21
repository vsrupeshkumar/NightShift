(() => {
  let button;
  function refresh() {
    if (!/^\/[^/]+\/[^/]+\/blob\/[^/]+\/.+/.test(location.pathname)) {
      button?.remove();
      return;
    }
    if (button?.isConnected) return;
    button = document.createElement("button");
    button.type = "button";
    button.textContent = "Open in StillGone";
    button.title = "Send the file path and selected function name to your paired local Guard tab";
    button.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:9999;border-radius:9px;padding:10px 15px;background:#102622;color:#78efd0;border:1px solid #377965;font:600 13px system-ui;cursor:pointer";
    button.onmousedown = event => event.preventDefault();
    button.onclick = async event => {
      if (!event.isTrusted) return;
      const selection = window.getSelection()?.toString().trim() ?? "";
      const symbol = selection.length <= 120 && /^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)?$/.test(selection) ? selection : "";
      const sent = await chrome.runtime.sendMessage({ kind: "preview", symbol }).catch(() => false);
      button.textContent = sent ? "Sent to StillGone" : "Pair your local Guard tab first";
      setTimeout(() => { button.textContent = "Open in StillGone"; }, 3500);
    };
    document.body.append(button);
  }
  refresh();
  document.addEventListener("turbo:load", refresh);
  window.addEventListener("popstate", refresh);
  window.navigation?.addEventListener("navigatesuccess", refresh);
})();
