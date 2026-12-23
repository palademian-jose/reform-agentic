const byId = (id) => document.getElementById(id);

function say(text) {
  byId("note").textContent = text;
}

function toggleMenu() {
  byId("panel").hidden = !byId("panel").hidden;
}

function renameFile() {
  say("Renamed");
}

async function deleteFile() {
  if (!confirm("Delete it for good?")) return;
  await fetch("/files/1", { method: "DELETE" });
  say("Deleted");
}

function neverUsed() {
  say("Nobody calls this");
}

byId("menu")?.addEventListener("click", toggleMenu);
byId("rename")?.addEventListener("click", renameFile);
byId("delete")?.addEventListener("click", deleteFile);
byId("card")?.addEventListener("click", function openCard() {
  say("Card opened");
});
byId("size")?.addEventListener("change", (event) => say(`Size ${event.target.value}`));
byId("search")?.addEventListener("input", function search(event) {
  say(`Looking for ${event.target.value}`);
});
