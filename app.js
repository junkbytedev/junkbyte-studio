// Junkbyte Studio: compose, schedule and track posts for the junkbyte-announcer bot.
// Everything goes through the GitHub API with a key stored on this device only.
{
  const OWNER = "junkbytedev";
  const REPO = "junkbyte-announcer";
  const TZ = "America/Chicago";
  const KEY = "jb-studio-token";
  const DRAFT = "jb-studio-draft";
  const API = `https://api.github.com/repos/${OWNER}/${REPO}`;
  const BSKY_IMAGE_LIMIT = 1_000_000;

  // Everywhere a post can go. `text` is this network's own text box, `auto` turns the
  // main message into a version that suits it, `count` measures it the way it does.
  const NETS = [
    { id: "discord", label: "Discord", to: "toDiscord", limit: 2000, count: (t) => t.length, auto: (t) => t },
    { id: "bluesky", label: "Bluesky", to: "toBluesky", limit: 300, count: (t) => graphemes(bskyVisible(t)), auto: (t) => plain(t, "bluesky") },
    { id: "x", label: "X", to: "toX", limit: 280, count: (t) => xLength(t), auto: (t) => plain(t, "x") },
    { id: "instagram", label: "Instagram", to: "toInstagram", limit: 2200, count: (t) => captionLength(t), auto: (t) => caption(t), photo: true },
    { id: "tiktok", label: "TikTok", to: "toTiktok", limit: 4000, count: (t) => captionLength(t), auto: (t) => caption(t), photo: true },
  ];
  const netLabel = (id) => (NETS.find((n) => n.id === id) || { label: id }).label;

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let token = "";
  try { token = localStorage.getItem(KEY) || ""; } catch {}

  const state = {
    ping: "none",
    whenMode: "now",
    image: null,        // { blob, name, type, url, path? } new upload, or { path } existing
    editing: null,      // { file, sha }
    posts: [],          // [{ file, sha, post }]
    posted: {},         // posted.json
    busy: false,
  };

  // ---------- Helpers: text, time, base64 ----------

  const URL_RE = /https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,!?:;]/g;
  function shortenUrl(url) {
    const bare = url.replace(/^https?:\/\//, "").replace(/^www\./, "");
    return bare.length > 30 ? bare.slice(0, 27) + "..." : bare;
  }
  const seg = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("en", { granularity: "grapheme" }) : null;
  const graphemes = (t) => (seg ? [...seg.segment(t)].length : [...t].length);
  const bskyVisible = (t) => t.replace(URL_RE, shortenUrl);
  // X counts every link as 23 characters, and emoji and most non-Latin characters as 2.
  function xLength(t) {
    const s = t.replace(URL_RE, "x".repeat(23));
    let n = 0;
    for (const g of seg ? [...seg.segment(s)].map((x) => x.segment) : [...s]) {
      if (/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(g)) { n += 2; continue; }
      for (const ch of g) {
        const c = ch.codePointAt(0);
        n += c <= 4351 || (c >= 8192 && c <= 8205) || (c >= 8208 && c <= 8223) || (c >= 8242 && c <= 8247) ? 1 : 2;
      }
    }
    return n;
  }
  const captionLength = (t) => t.length + (t.match(/\n/g) || []).length;
  // Only Discord shows **bold**, and links should credit the right network in Steam's UTM report.
  const plain = (t, source) => t.replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1").replace(/utm_source=discord/g, `utm_source=${source}`);
  // Links can't be tapped in Instagram and TikTok captions, so drop the tracking part and keep them short.
  const caption = (t) => plain(t, "").replace(URL_RE, (u) => u.split("?")[0]);

  function linkify(escaped, shorten) {
    return escaped.replace(/https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,!?:;]/g, (u) => {
      const raw = u.replace(/&amp;/g, "&");
      return `<a href="${u}" target="_blank" rel="noopener">${shorten ? esc(shortenUrl(raw)) : u}</a>`;
    });
  }
  function discordHtml(text, ping) {
    let h = esc(text);
    h = h.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/__(.+?)__/g, "<u>$1</u>").replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>");
    h = linkify(h, false);
    if (ping !== "none") h = `<span class="mention">@${ping}</span> ` + h;
    return h;
  }
  function bskyHtml(text) {
    return tagHtml(linkify(esc(text), true));
  }
  function tagHtml(h) {
    return h.replace(/(^|\s)(#[\p{L}\p{N}_]+)/gu, '$1<span class="tagged">$2</span>');
  }

  function zoneParts(date) {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(date).map((x) => [x.type, x.value]));
    return p;
  }
  function zoneOffsetMs(date) {
    const p = zoneParts(date);
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(date.getTime() / 1000) * 1000;
  }
  // "2026-12-14 10:00" (Central) or ISO with Z -> Date
  function parseWhen(v) {
    if (/[zZ]|[+-]\d\d:?\d\d$/.test(v)) return new Date(v);
    const m = v.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/);
    if (!m) return new Date(NaN);
    const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0));
    let g = wall;
    for (let i = 0; i < 2; i++) g = wall - zoneOffsetMs(new Date(g));
    return new Date(g);
  }
  // Date -> "YYYY-MM-DDTHH:MM" in Central, for datetime-local inputs
  function toLocalInput(date) {
    const p = zoneParts(date);
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  }
  const fmtWhen = (d) => d.toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  function relTime(d) {
    const diff = d - Date.now(), abs = Math.abs(diff);
    const unit = abs < 3.6e6 ? ["minute", 6e4] : abs < 8.64e7 ? ["hour", 3.6e6] : ["day", 8.64e7];
    const n = Math.round(diff / unit[1]);
    return new Intl.RelativeTimeFormat("en", { numeric: "auto" }).format(n, unit[0]);
  }

  function b64FromBytes(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  const b64FromText = (t) => b64FromBytes(new TextEncoder().encode(t));
  const textFromB64 = (b) => new TextDecoder().decode(Uint8Array.from(atob(b.replace(/\n/g, "")), (c) => c.charCodeAt(0)));

  // ---------- Post file format (same as the bot) ----------

  function parsePost(source) {
    const m = source.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    if (!m) return null;
    const meta = {};
    for (const line of m[1].split("\n")) {
      const kv = line.match(/^([A-Za-z_]+):\s*(.*)$/);
      if (kv && !line.trim().startsWith("#")) meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, "");
    }
    const sections = {};
    let cur = null;
    for (const line of m[2].split("\n")) {
      const h = line.match(/^##\s+(discord|bluesky|x|instagram|tiktok)\s*$/i);
      if (h) { cur = h[1].toLowerCase(); sections[cur] = []; } else if (cur) sections[cur].push(line);
    }
    const text = {};
    for (const [k, v] of Object.entries(sections)) { const t = v.join("\n").trim(); if (t) text[k] = t; }
    return { meta, text, when: meta.when ? parseWhen(meta.when) : new Date(NaN) };
  }
  // Lines the bot understands but this page can't edit, so saving a post keeps them.
  const KEPT = ["video", "video_tall", "video_alt", "needs_steam_release"];
  function buildPost({ when, ping, image, imageAlt, text, kept = {} }) {
    const lines = ["---", `when: ${when}`];
    if (ping && ping !== "none") lines.push(`ping: ${ping}`);
    if (image) lines.push(`image: ${image}`);
    if (image && imageAlt) lines.push(`image_alt: ${imageAlt.replace(/\s+/g, " ").trim()}`);
    for (const key of KEPT) if (kept[key]) lines.push(`${key}: ${kept[key]}`);
    lines.push("---");
    for (const n of NETS) if (text[n.id]) lines.push(`## ${n.label}`, text[n.id].trim(), "");
    return lines.join("\n");
  }

  // ---------- GitHub ----------

  async function gh(path, opts = {}) {
    const res = await fetch(path.startsWith("http") ? path : API + path, {
      cache: "no-store",
      ...opts,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(opts.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    if (res.status === 404 && opts.allow404) return null;
    if (!res.ok) {
      let detail = "";
      try { detail = (await res.json()).message || ""; } catch {}
      const err = new Error(res.status === 401 ? "GitHub didn't accept the key. Reconnect in Settings." :
        res.status === 403 || res.status === 404 ? `GitHub refused (${res.status}). Check the key has Contents and Actions set to Read and write on ${REPO}.` :
        `GitHub error ${res.status}${detail ? ": " + detail : ""}`);
      err.status = res.status;
      throw err;
    }
    return res.status === 204 ? null : res.json();
  }
  const putFile = (path, contentB64, message, sha) =>
    gh(`/contents/${path}`, { method: "PUT", body: JSON.stringify({ message, content: contentB64, ...(sha ? { sha } : {}) }) });

  async function loadAll() {
    const [dir, postedFile] = await Promise.all([
      gh("/contents/posts", { allow404: true }),
      gh("/contents/posted.json", { allow404: true }),
    ]);
    state.posted = postedFile ? JSON.parse(textFromB64(postedFile.content) || "{}") : {};
    const files = (dir || []).filter((f) => f.type === "file" && f.name.endsWith(".md"));
    const loaded = await Promise.all(files.map(async (f) => {
      try {
        const blob = await gh(`/git/blobs/${f.sha}`);
        return { file: f.name, sha: f.sha, post: parsePost(textFromB64(blob.content)) };
      } catch { return null; }
    }));
    state.posts = loaded.filter((x) => x && x.post);
    renderLists();
  }

  async function loadRunStatus() {
    try {
      const runs = await gh("/actions/runs?per_page=1");
      const r = runs.workflow_runs && runs.workflow_runs[0];
      const el = $("runStatus");
      if (!r) { el.hidden = true; return; }
      el.hidden = false;
      el.className = "run " + (r.status !== "completed" ? "busy" : r.conclusion === "success" ? "ok" : "bad");
      el.textContent = r.status !== "completed" ? "Bot is running" : r.conclusion === "success" ? "Bot OK" : "Bot needs a look";
      el.onclick = () => window.open(r.html_url, "_blank", "noopener");
      el.title = `Last run ${relTime(new Date(r.created_at))}`;
    } catch {}
  }

  // ---------- Composer ----------

  const templates = [
    { name: "BGBB clip", discord: "New clip from Baby Go Boom Boom!!! 🍼💥\n\n[what happens in the clip]\n\nWishlist: https://store.steampowered.com/app/5810640/Baby_Go_Boom_Boom/?utm_source=discord&utm_medium=post&utm_campaign=bgbb-clips", bluesky: "[what happens in the clip] 🍼💥\n\nWishlist Baby Go Boom Boom!!! on Steam: https://store.steampowered.com/app/5810640/Baby_Go_Boom_Boom/?utm_source=bluesky&utm_medium=post&utm_campaign=bgbb-clips\n\n#indiegame #gamedev" },
    { name: "HONKSHOT update", discord: "**HONKSHOT update is live!**\n\n• [change]\n• [change]\n• [fix]\n\nPlay free: https://store.steampowered.com/app/5590730/HONKSHOT/?utm_source=discord&utm_medium=post&utm_campaign=honkshot-update", bluesky: "HONKSHOT update is live: [headline change]. Free on Steam 👇\nhttps://store.steampowered.com/app/5590730/HONKSHOT/?utm_source=bluesky&utm_medium=post&utm_campaign=honkshot-update\n\n#indiegame" },
    { name: "Play night", discord: "**Play night tonight at [time] Central!** 🎮\n\nJump in the voice channel and play [game] with us. Bring a friend.", bluesky: "Play night tonight at [time] Central. Come play [game] with the devs on our Discord: https://discord.gg/8ehkZW8aUJ" },
    { name: "Dev log", discord: "**Dev log:** [what we worked on this week]\n\n[a few lines]", bluesky: "Dev log: [what we worked on this week] #gamedev #indiedev" },
  ];
  $("template").insertAdjacentHTML("beforeend", templates.map((t, i) => `<option value="${i}">${esc(t.name)}</option>`).join(""));
  $("template").addEventListener("change", (e) => {
    const t = templates[e.target.value];
    e.target.value = "";
    if (!t) return;
    $("text").value = t.discord;
    clearOwnText();
    setOwnText("bluesky", t.bluesky);
    setOwnText("x", t.bluesky.replace(/utm_source=bluesky/g, "utm_source=x"));
    refresh();
    $("text").focus();
  });

  function segButtons(id, key) {
    $(id).addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      setSeg(id, key, b.dataset.v);
    });
  }
  function setSeg(id, key, v) {
    state[key] = v;
    for (const b of $(id).querySelectorAll("button")) {
      b.classList.toggle("on", b.dataset.v === v);
      b.setAttribute("aria-checked", b.dataset.v === v);
      b.setAttribute("role", "radio");
    }
    refresh();
  }
  segButtons("ping", "ping");
  segButtons("whenMode", "whenMode");

  // One text box per network, used only when "Different text" is ticked for it.
  $("ownTexts").innerHTML = NETS.slice(1).map((n) => `
    <div class="field own" id="own-${n.id}" hidden>
      <label class="switch"><input type="checkbox" id="split-${n.id}"><span>Different text for ${n.label}</span></label>
      <textarea id="text-${n.id}" rows="4" aria-label="${n.label} text" hidden></textarea>
    </div>`).join("");
  function setOwnText(id, text) {
    $(`split-${id}`).checked = true;
    $(`text-${id}`).value = text;
  }
  function clearOwnText() {
    for (const n of NETS.slice(1)) { $(`split-${n.id}`).checked = false; $(`text-${n.id}`).value = ""; }
  }

  // The networks ticked, and the text each one gets
  function values() {
    const main = $("text").value.trim();
    const on = NETS.filter((n) => $(n.to).checked);
    const text = {};
    for (const n of on) {
      // Discord always uses the main box. The first network does too when Discord is off.
      const own = n.id !== "discord" && on[0] !== n && $(`split-${n.id}`).checked;
      text[n.id] = own ? $(`text-${n.id}`).value.trim() : n.auto(main);
    }
    return { main, on, text };
  }

  function problems(v) {
    const out = [];
    const bskyOn = v.on.some((n) => n.id === "bluesky");
    if (!v.on.length) out.push("Pick at least one place to post.");
    for (const n of v.on) {
      if (!v.text[n.id]) out.push(v.main ? `Write the ${n.label} text.` : "Write the message.");
      const over = n.count(v.text[n.id]) - n.limit;
      if (over > 0) out.push(`${n.label} text is ${over} characters too long. Shorten it, or give ${n.label} its own text.`);
    }
    const photo = v.on.filter((n) => n.photo).map((n) => n.label).join(" and ");
    const kept = state.editing?.meta || {};
    if (photo && !state.image && !kept.video && !kept.video_tall) out.push(`Add a picture for ${photo}.`);
    if (photo && state.image && /gif$/i.test(state.image.type || state.image.path || "")) out.push(`${photo} can't take a GIF. Use a JPG or PNG, or untick ${photo}.`);
    if (state.image && bskyOn && !$("imageAlt").value.trim()) out.push("Describe the picture for Bluesky.");
    if (state.image && state.image.blob && bskyOn && state.image.blob.size > BSKY_IMAGE_LIMIT) out.push("The picture is over 1 MB, which Bluesky refuses. Use a smaller GIF.");
    if (state.whenMode === "later") {
      const w = $("whenInput").value;
      if (!w) out.push("Pick a date and time.");
      else if (parseWhen(w.replace("T", " ")) < Date.now() - 60000) out.push("That time has passed. Pick a future time or use Now.");
    }
    return out;
  }

  function refresh() {
    const v = values();
    const lead = v.on[0];
    for (const n of NETS.slice(1)) {
      $(`own-${n.id}`).hidden = !v.on.includes(n) || n === lead;
      const box = $(`text-${n.id}`), split = $(`split-${n.id}`).checked;
      box.hidden = !split;
      // Start its own text from the main message instead of an empty box
      if (split && !box.value && document.activeElement === $(`split-${n.id}`)) box.value = n.auto(v.main);
    }
    $("textLabel").textContent = v.on.length > 1 ? "Message" : lead ? `${lead.label} message` : "Message";
    $("whenField").hidden = state.whenMode !== "later";
    if (state.whenMode === "later" && !$("whenInput").value) {
      const d = new Date(Date.now() + 3.6e6);
      d.setMinutes(0, 0, 0);
      $("whenInput").value = toLocalInput(d);
    }
    const text = values().text;
    // previews, each with its own counter
    const imgUrl = state.image && state.image.url;
    for (const n of NETS) {
      const card = $(`pv-${n.id}`), t = text[n.id];
      card.hidden = !v.on.includes(n);
      if (card.hidden) continue;
      const used = t ? n.count(t) : 0;
      const counter = card.querySelector(".counter");
      counter.textContent = `${used} / ${n.limit}`;
      counter.classList.toggle("over", used > n.limit);
      card.querySelector(".pv-text").innerHTML = !t ? '<span class="pv-hint">Your post shows here.</span>' :
        n.id === "discord" ? discordHtml(t, state.ping) : n.photo ? tagHtml(esc(t)) : bskyHtml(t);
      const img = card.querySelector(".pv-img");
      img.hidden = !imgUrl;
      if (imgUrl) img.src = imgUrl;
    }
    $("pvEmpty").hidden = v.on.length > 0;
    $("imageAlt").hidden = !state.image;
    $("submit").textContent = state.editing ? "Save changes" : state.whenMode === "now" ? "Post now" : "Schedule";
    saveDraft();
  }
  for (const id of ["text", "imageAlt", "whenInput"]) $(id).addEventListener("input", refresh);
  $("ownTexts").addEventListener("input", refresh);
  for (const n of NETS) $(n.to).addEventListener("change", refresh);

  // Drafts survive a closed tab on this device
  function saveDraft() {
    if (state.editing) return;
    try {
      localStorage.setItem(DRAFT, JSON.stringify({
        text: $("text").value, on: NETS.filter((n) => $(n.to).checked).map((n) => n.id),
        own: Object.fromEntries(NETS.slice(1).filter((n) => $(`split-${n.id}`).checked).map((n) => [n.id, $(`text-${n.id}`).value])),
        ping: state.ping, alt: $("imageAlt").value,
      }));
    } catch {}
  }
  function loadDraft() {
    try {
      const d = JSON.parse(localStorage.getItem(DRAFT) || "null");
      if (!d) return;
      $("text").value = d.text || "";
      if (d.on) for (const n of NETS) $(n.to).checked = d.on.includes(n.id);
      for (const [id, t] of Object.entries(d.own || {})) setOwnText(id, t);
      $("imageAlt").value = d.alt || "";
      setSeg("ping", "ping", d.ping || "none");
    } catch {}
  }

  // ---------- Images ----------

  async function shrinkImage(file) {
    if (file.type === "image/gif" || file.size <= BSKY_IMAGE_LIMIT * 0.95) return file;
    const bmp = await createImageBitmap(file);
    let scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    for (let q = 0.9; ; q -= 0.1) {
      const c = document.createElement("canvas");
      c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", Math.max(q, 0.5)));
      if (blob.size <= BSKY_IMAGE_LIMIT * 0.95 || scale < 0.3) return new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" });
      if (q <= 0.6) { scale *= 0.8; q = 0.9; }
    }
  }
  // Instagram and TikTok take JPGs, and Instagram refuses pictures wider than 1.91:1 or
  // taller than 4:5, so convert and add ink-coloured edges when a picture needs it.
  async function fitPhoto(file) {
    const bmp = await createImageBitmap(file);
    const ratio = bmp.width / bmp.height;
    if (file.type === "image/jpeg" && ratio <= 1.9 && ratio >= 0.8) return file;
    const c = document.createElement("canvas");
    c.width = ratio < 0.8 ? Math.ceil(bmp.height * 0.8) : bmp.width;
    c.height = ratio > 1.9 ? Math.ceil(bmp.width / 1.9) : bmp.height;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#080a0b";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, Math.round((c.width - bmp.width) / 2), Math.round((c.height - bmp.height) / 2));
    const blob = await new Promise((done) => c.toBlob(done, "image/jpeg", 0.92));
    return shrinkImage(new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" }));
  }
  async function setImage(file) {
    if (!file) return;
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) return toast("Use a PNG, JPG, GIF or WebP.");
    $("imageInfo").textContent = "Preparing…";
    try {
      const f = await shrinkImage(file);
      if (state.image && state.image.url && state.image.blob) URL.revokeObjectURL(state.image.url);
      state.image = { blob: f, name: f.name, type: f.type, url: URL.createObjectURL(f) };
      $("imagePreview").src = state.image.url;
      $("imagePreview").hidden = false;
      $("dropText").hidden = true;
      $("removeImage").hidden = false;
      $("imageInfo").textContent = `${(f.size / 1024).toFixed(0)} KB${f !== file ? " (shrunk for Bluesky)" : ""}`;
    } catch {
      $("imageInfo").textContent = "";
      toast("Couldn't read that picture.");
    }
    refresh();
  }
  function clearImage() {
    if (state.image && state.image.blob) URL.revokeObjectURL(state.image.url);
    state.image = null;
    $("imageInput").value = "";
    $("imagePreview").hidden = true;
    $("dropText").hidden = false;
    $("dropText").textContent = "Tap to add, or drop a file here";
    $("removeImage").hidden = true;
    $("imageInfo").textContent = "";
    refresh();
  }
  $("imageInput").addEventListener("change", (e) => setImage(e.target.files[0]));
  $("removeImage").addEventListener("click", clearImage);
  const drop = $("drop");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); setImage(e.dataTransfer.files[0]); });

  // ---------- Submit ----------

  function slug(text) {
    return (text || "post").toLowerCase().replace(/https?:\/\/\S+/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").split("-").slice(0, 5).join("-") || "post";
  }

  async function submit() {
    if (state.busy) return;
    const v = values();
    const errs = problems(v);
    if (errs.length) return showMsg(errs[0], "err");
    state.busy = true;
    $("submit").disabled = true;
    const now = state.whenMode === "now";
    const whenDate = now ? new Date() : parseWhen($("whenInput").value.replace("T", " "));
    const when = now ? whenDate.toISOString().replace(/\.\d+Z$/, "Z") : $("whenInput").value.replace("T", " ");
    try {
      let imagePath = state.image && state.image.path;
      if (state.image && state.image.blob) {
        showMsg("Uploading picture…");
        if (v.on.some((n) => n.photo)) {
          const f = await fitPhoto(state.image.blob);
          state.image = { ...state.image, blob: f, name: f.name, type: f.type };
        }
        const stamp = toLocalInput(new Date()).replace(/[-:T]/g, "");
        imagePath = `images/${stamp}-${slug(state.image.name.replace(/\.\w+$/, ""))}.${state.image.type.split("/")[1].replace("jpeg", "jpg")}`;
        const bytes = new Uint8Array(await state.image.blob.arrayBuffer());
        await putFile(imagePath, b64FromBytes(bytes), `Add image ${imagePath}`);
      }
      const content = buildPost({ when, ping: v.text.discord ? state.ping : "none", image: imagePath, imageAlt: $("imageAlt").value, text: v.text, kept: state.editing?.meta });
      const file = state.editing ? state.editing.file : `${toLocalInput(whenDate).replace("T", "-").replace(":", "")}-${slug(v.main)}.md`;
      showMsg(now ? "Sending…" : "Scheduling…");
      await putFile(`posts/${file}`, b64FromText(content), `${state.editing ? "Edit" : now ? "Post" : "Schedule"} ${file}`, state.editing && state.editing.sha);
      const wasEditing = !!state.editing;
      resetComposer();
      if (now) {
        showMsg("Sent to the bot. It usually posts within a minute or two.", "good");
        watchPosted(file, Object.keys(v.text));
      } else {
        showMsg(`${wasEditing ? "Saved" : "Scheduled"} for ${fmtWhen(whenDate)} Central.`, "good");
        toast(wasEditing ? "Changes saved" : "Scheduled");
      }
      loadAll().catch(() => {});
      setTimeout(loadRunStatus, 4000);
    } catch (e) {
      showMsg(e.message, "err");
    } finally {
      state.busy = false;
      $("submit").disabled = false;
    }
  }
  $("submit").addEventListener("click", submit);

  async function watchPosted(file, channels) {
    const start = Date.now();
    while (Date.now() - start < 4 * 60 * 1000) {
      await new Promise((r) => setTimeout(r, 6000));
      loadRunStatus();
      try {
        const f = await gh("/contents/posted.json", { allow404: true });
        const posted = f ? JSON.parse(textFromB64(f.content)) : {};
        const done = channels.filter((c) => posted[file] && posted[file][c] && !posted[file][c].due);
        if (done.length === channels.length) {
          state.posted = posted;
          showMsg(`Posted to ${channels.map(netLabel).join(", ")}.`, "good");
          toast("Posted");
          loadAll().catch(() => {});
          return;
        }
      } catch {}
    }
    showMsg("Still waiting on the bot. Check the status button at the top, or the Posted tab in a minute.");
  }

  function resetComposer() {
    state.editing = null;
    $("composeTitle").textContent = "New post";
    $("cancelEdit").hidden = true;
    $("text").value = ""; $("imageAlt").value = "";
    clearOwnText();
    clearImage();
    setSeg("ping", "ping", "none");
    setSeg("whenMode", "whenMode", "now");
    $("whenInput").value = "";
    try { localStorage.removeItem(DRAFT); } catch {}
    refresh();
  }
  $("cancelEdit").addEventListener("click", () => { resetComposer(); showMsg(""); });

  function showMsg(text, kind) {
    const m = $("composeMsg");
    m.textContent = text;
    m.className = "msg" + (kind ? " " + kind : "");
  }
  let toastTimer;
  function toast(text) {
    const t = $("toast");
    t.textContent = text;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
  }

  // Videos: copy the text and open an app that takes them
  const shareTargets = {
    buffer: "https://publish.buffer.com/",
    youtube: "https://studio.youtube.com/",
  };
  document.querySelector(".share-row").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-share]");
    if (!b) return;
    const v = values();
    const text = caption(v.main);
    const copying = navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject();
    window.open(shareTargets[b.dataset.share], "_blank", "noopener");
    try { await copying; toast("Text copied"); } catch { toast("Couldn't copy. Select the text and copy it."); }
  });

  // ---------- Lists ----------

  function channelsOf(p) { return Object.keys(p.post.text); }
  function isDone(p) {
    const s = state.posted[p.file] || {};
    return channelsOf(p).every((c) => s[c] && !s[c].due);
  }

  function renderLists() {
    const upcoming = state.posts.filter((p) => !isDone(p)).sort((a, b) => a.post.when - b.post.when);
    const done = state.posts.filter(isDone).sort((a, b) => lastPostedAt(b) - lastPostedAt(a));
    $("queueCount").textContent = upcoming.length || "";
    $("queueEmpty").hidden = upcoming.length > 0;
    $("historyEmpty").hidden = done.length > 0;
    $("queueList").innerHTML = upcoming.map((p) => itemHtml(p, false)).join("");
    $("historyList").innerHTML = done.slice(0, 50).map((p) => itemHtml(p, true)).join("");
  }
  function lastPostedAt(p) {
    const s = state.posted[p.file] || {};
    return Math.max(0, ...Object.values(s).map((x) => +new Date(x.at)));
  }
  function itemHtml(p, done) {
    const s = state.posted[p.file] || {};
    const when = done ? new Date(lastPostedAt(p)) : p.post.when;
    const overdue = !done && when < Date.now();
    const text = Object.values(p.post.text)[0] || "";
    const badges = channelsOf(p).map((c) => {
      const rec = s[c];
      if (rec && rec.url && /^https:\/\//.test(rec.url)) return `<a class="badge done" href="${esc(rec.url)}" target="_blank" rel="noopener">${netLabel(c)} ✓</a>`;
      // Handed to Buffer, which posts it at the set time.
      if (rec && rec.due) return `<span class="badge">${netLabel(c)}: in Buffer</span>`;
      return `<span class="badge${rec ? " done" : ""}">${netLabel(c)}${rec ? " ✓" : ""}</span>`;
    }).join("");
    const extra = [p.post.meta.ping && p.post.meta.ping !== "none" ? `<span class="badge">@${esc(p.post.meta.ping)}</span>` : "", p.post.meta.video || p.post.meta.video_tall ? '<span class="badge">Video</span>' : p.post.meta.image ? '<span class="badge">Picture</span>' : "",
      p.post.meta.needs_steam_release ? '<span class="badge">After Steam release</span>' : ""].join("");
    const actions = done ? "" : `<div class="actions">
        <button class="btn small" data-act="edit" data-file="${esc(p.file)}">Edit</button>
        <button class="btn small" data-act="now" data-file="${esc(p.file)}">Post now</button>
        <button class="btn small danger" data-act="delete" data-file="${esc(p.file)}">Delete</button>
      </div>`;
    return `<li class="item">
      <div class="item-top"><span class="item-when">${esc(fmtWhen(when))}</span><span class="item-rel">${overdue ? "sending at the next check" : esc(relTime(when))}</span></div>
      <div class="item-text">${esc(text)}</div>
      <div class="badges">${badges}${extra}</div>
      ${actions}
    </li>`;
  }

  document.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    const p = state.posts.find((x) => x.file === b.dataset.file);
    if (!p) return;
    const act = b.dataset.act;
    if (act === "edit") return startEdit(p);
    if (act === "delete") {
      if (!(await ask("Delete this post?", "It won't go out. This can't be undone from here."))) return;
      try {
        await gh(`/contents/posts/${encodeURIComponent(p.file)}`, { method: "DELETE", body: JSON.stringify({ message: `Delete ${p.file}`, sha: p.sha }) });
        toast("Deleted");
        loadAll();
      } catch (err) { toast(err.message); }
    }
    if (act === "now") {
      if (!(await ask("Post this now?", "It goes out within about a minute."))) return;
      try {
        const m = p.post.meta;
        const content = buildPost({
          when: new Date().toISOString().replace(/\.\d+Z$/, "Z"), ping: m.ping, image: m.image, imageAlt: m.image_alt,
          text: p.post.text, kept: m,
        });
        await putFile(`posts/${p.file}`, b64FromText(content), `Post ${p.file} now`, p.sha);
        toast("Sent to the bot");
        watchPosted(p.file, channelsOf(p));
        loadAll();
      } catch (err) { toast(err.message); }
    }
  });

  function startEdit(p) {
    const t = p.post.text;
    state.editing = { file: p.file, sha: p.sha, meta: p.post.meta };
    $("composeTitle").textContent = "Edit scheduled post";
    $("cancelEdit").hidden = false;
    const used = NETS.filter((n) => t[n.id]);
    for (const n of NETS) $(n.to).checked = used.includes(n);
    $("text").value = t[used[0].id];
    clearOwnText();
    for (const n of used.slice(1)) if (t[n.id] !== n.auto(t[used[0].id])) setOwnText(n.id, t[n.id]);
    clearImage();
    if (p.post.meta.image) {
      state.image = { path: p.post.meta.image, url: "" };
      $("dropText").hidden = false;
      $("dropText").textContent = `Keeps ${p.post.meta.image.split("/").pop()}. Tap to replace.`;
      $("removeImage").hidden = false;
    }
    $("imageAlt").value = p.post.meta.image_alt || "";
    setSeg("ping", "ping", p.post.meta.ping || "none");
    setSeg("whenMode", "whenMode", "later");
    $("whenInput").value = toLocalInput(p.post.when);
    state.editing = { file: p.file, sha: p.sha, meta: p.post.meta };
    refresh();
    showTab("compose");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function ask(title, text) {
    const d = $("confirm");
    $("confirmTitle").textContent = title;
    $("confirmText").textContent = text;
    d.returnValue = "";
    d.showModal();
    return new Promise((r) => d.addEventListener("close", () => r(d.returnValue === "yes"), { once: true }));
  }

  // ---------- Tabs (phones) ----------

  function showTab(name) {
    for (const b of document.querySelectorAll(".tabs button")) b.classList.toggle("on", b.dataset.tab === name);
    for (const s of document.querySelectorAll("[data-pane]")) s.hidden = s.dataset.pane !== name;
  }
  document.querySelector(".tabs").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b) showTab(b.dataset.tab);
  });
  for (const b of document.querySelectorAll("[data-refresh]")) b.addEventListener("click", () => { loadAll().then(() => toast("Up to date")).catch((e) => toast(e.message)); loadRunStatus(); });

  // ---------- Setup + settings ----------

  $("setupForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    token = $("tokenInput").value.trim();
    const m = $("setupMsg");
    m.className = "msg"; m.textContent = "Checking…";
    try {
      const repo = await gh("");
      if (!repo.permissions || !repo.permissions.push) throw new Error("This key can read the repo but can't write to it. Set Contents to Read and write.");
      try { localStorage.setItem(KEY, token); } catch {}
      $("tokenInput").value = "";
      start();
    } catch (err) {
      token = "";
      m.className = "msg err"; m.textContent = err.message;
    }
  });
  $("openSettings").addEventListener("click", () => {
    $("repoName").textContent = `${OWNER}/${REPO}`;
    $("repoLink").href = `https://github.com/${OWNER}/${REPO}`;
    $("settings").showModal();
  });
  $("disconnect").addEventListener("click", () => {
    try { localStorage.removeItem(KEY); } catch {}
    token = "";
    $("settings").close();
    showSetup();
  });

  function showSetup() {
    $("setup").hidden = false;
    $("app").hidden = true;
    $("openSettings").hidden = true;
    $("runStatus").hidden = true;
  }
  function start() {
    $("setup").hidden = true;
    $("app").hidden = false;
    $("openSettings").hidden = false;
    if (window.matchMedia("(max-width: 899px)").matches) showTab("compose");
    loadDraft();
    refresh();
    loadAll().catch((e) => { showMsg(e.message, "err"); if (e.status === 401) showSetup(); });
    loadRunStatus();
  }
  setInterval(() => { if (token && !document.hidden) { loadRunStatus(); } }, 30000);
  document.addEventListener("visibilitychange", () => { if (token && !document.hidden) loadAll().catch(() => {}); });

  if (token) start(); else showSetup();
}
