(() => {
  const scope = document.getElementById("scope");
  if (!scope || !document.getElementById("depth")) return;
  const pair = document.createElement("button");
  pair.textContent = "Pair GitHub";
  pair.type = "button";
  const note = document.createElement("p");
  note.className = "caption";
  note.role = "status";
  pair.onclick = async e => {
    if (!e.isTrusted) return;
    const paired = await chrome.runtime.sendMessage({ kind: "pair" }).catch(() => false);
    note.textContent = paired ? "Paired until reload or another tab pairs. Open a GitHub file to send its path." : "Pairing failed.";
  };
  scope.prepend(pair, note);
  chrome.runtime.onMessage.addListener((request, sender, reply) => {
    if (sender.id !== chrome.runtime.id || request.kind !== "select" || scope.hidden) return;
    const depth = document.getElementById("depth");
    if (depth.disabled) { reply(false); return; }
    depth.value = "function";
    document.getElementById("source").value = request.path;
    document.getElementById("symbol").value = request.symbol;
    document.getElementById("statement").value = "1";
    depth.dispatchEvent(new Event("input", { bubbles: true }));
    note.textContent = "From " + request.repo + ". Confirm this archive matches and check the path, especially for branches containing slashes. Choose a checkpoint to rehearse.";
    scope.scrollIntoView({ block: "center" });
    reply(true);
  });
})();
