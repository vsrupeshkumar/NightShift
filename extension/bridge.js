// Pin the actual document, not just the tab. Reloading the lab requires re-pairing.
async function route(request, sender) {
  if (sender.frameId !== 0 || !sender.tab || !sender.documentId) return false;
  const url = new URL(sender.url);
  if (request.kind === "pair" && url.protocol === "http:" && url.hostname === "127.0.0.1" && url.pathname === "/guard") {
    await chrome.storage.session.set({ lab: { tab: sender.tab.id, document: sender.documentId } });
    return true;
  }
  if (request.kind !== "preview" || url.origin !== "https://github.com") return false;
  const match = /^\/([^/]+)\/([^/]+)\/blob\/[^/]+\/(.+)$/.exec(url.pathname);
  if (!match) return false;
  const path = decodeURIComponent(match[3]);
  if (path.length > 1024 || path.split("/").some(p => !p || p === "." || p === ".." || p === ".git") ||
      /[\\:\x00-\x1f]/.test(path)) return false;
  const { lab } = await chrome.storage.session.get("lab");
  if (!lab) return false;
  const symbol = /^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)?$/.test(request.symbol) ? request.symbol : "";
  const accepted = await chrome.tabs.sendMessage(lab.tab, { kind: "select", repo: match[1] + "/" + match[2], path, symbol },
    { documentId: lab.document });
  if (accepted) await chrome.tabs.update(lab.tab, { active: true });
  return !!accepted;
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  route(message, sender).then(reply, () => reply(false));
  return true;
});
