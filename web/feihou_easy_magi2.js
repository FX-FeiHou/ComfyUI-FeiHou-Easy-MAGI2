import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

// 素材卡片的外观和操作沿用 Easy H3；类名和拖拽标识独立，两个节点包可以同时使用。
const MAIN = "FeiHouEasyMAGI2";
const MEDIA = "FeiHouEasyMAGI2Media";
const LOADER = "FeiHouEasyMAGI2Loader";
const LORA = "FeiHouEasyMAGI2Lora";
const LIMITS = Object.freeze({ image: 9, video: 3, audio: 3 });
const TAGS = Object.freeze({ image: "Image", video: "Video", audio: "Audio" });
const TITLES = Object.freeze({
    image: "参考图片（最多 9 张）",
    video: "参考视频（最多 3 段，每段 2–30 秒）",
    audio: "参考音频（最多 3 段，每段 2–30 秒）",
});
const ACCEPT = Object.freeze({ image: "image/*", video: "video/*", audio: "audio/*,video/*" });
const EXTENSIONS = Object.freeze({
    image: /\.(png|jpe?g|webp|gif|bmp)$/i,
    video: /\.(mp4|webm|mov|mkv|avi|m4v)$/i,
    audio: /\.(mp3|wav|flac|ogg|m4a|aac|opus|mp4|webm|mov)$/i,
});
const REORDER_MIME = "application/x-feihou-magi2-media";
const WHOLE = "00:00-00:00";
// 面板只给最小高度，节点拉长时多出来的高度由 CSS 分给卡片；不用脚本测量，新旧节点模式都不会互相撑高
const PANEL_MIN_HEIGHT = 384;
const MEDIA_NODE_HEIGHT = 570; // 新建节点的默认高度
const TIER_MIN_HEIGHT = 178;
const LOADER_NODE_HEIGHT = 384;

const widgetOf = (node, name) => node.widgets?.find((w) => w.name === name);
const stop = (event) => event.stopPropagation();

function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
}

function notify(message, severity = "error") {
    const toast = app.extensionManager?.toast;
    if (toast?.add) toast.add({ severity, summary: "Easy MAGI-2", detail: message, life: 6000 });
    else console.warn(`[Easy MAGI-2] ${message}`);
}

// ---------------------------------------------------------------- 素材数据

function readItems(node) {
    try {
        const items = JSON.parse(widgetOf(node, "media_json")?.value || "{}").items;
        return Array.isArray(items) ? items.filter((i) => LIMITS[i?.type] && i.slot >= 1 && i.slot <= LIMITS[i.type] && i.filename) : [];
    } catch {
        return [];
    }
}

function writeItems(node, items) {
    const widget = widgetOf(node, "media_json");
    if (!widget) return;
    const kinds = Object.keys(LIMITS);
    items.sort((a, b) => kinds.indexOf(a.type) - kinds.indexOf(b.type) || a.slot - b.slot);
    widget.value = items.length ? JSON.stringify({ v: 1, items }) : "";
    node.graph?.change?.();
    app.graph?.setDirtyCanvas?.(true, true);
    renderGallery(node);
}

const findItem = (node, type, slot) => readItems(node).find((i) => i.type === type && i.slot === slot);

function setItem(node, type, slot, record) {
    const items = readItems(node).filter((i) => !(i.type === type && i.slot === slot));
    if (record) items.push({ ...record, type, slot });
    writeItems(node, items);
}

function moveItem(node, type, from, to) {
    const items = readItems(node);
    for (const item of items) {
        if (item.type !== type) continue;
        if (item.slot === from) item.slot = to;
        else if (item.slot === to) item.slot = from;
    }
    writeItems(node, items);
}

function viewUrl(item) {
    const query = new URLSearchParams({ filename: item.filename, subfolder: item.subfolder || "", type: item.storage || "input" });
    return api.apiURL(`/view?${query}`);
}

function fits(type, file) {
    const kind = String(file?.type || "").split("/")[0];
    if (["image", "video", "audio"].includes(kind)) return kind === type || (type === "audio" && kind === "video");
    return EXTENSIONS[type].test(file?.name || "");
}

async function uploadOne(node, type, slot, file) {
    const cell = node.__m2Cells?.[`${type}${slot}`];
    cell?.classList.add("is-uploading");
    try {
        const body = new FormData();
        body.append("image", file, file.name || `${type}_${slot}`);
        body.append("type", "input");
        const response = await api.fetchApi("/upload/image", { method: "POST", body });
        if (response.status === 413) throw new Error(`${file.name} 太大，超过了 ComfyUI 的上传上限`);
        if (!response.ok) throw new Error(`${file.name} 上传失败（${response.status}）`);
        const saved = await response.json();
        if (!saved?.name) throw new Error("ComfyUI 没有返回文件名");
        setItem(node, type, slot, { filename: saved.name, subfolder: saved.subfolder || "", storage: saved.type || "input" });
    } catch (error) {
        notify(error?.message || String(error));
    } finally {
        cell?.classList.remove("is-uploading");
    }
}

// 一次给多个文件时，从这张卡片起按文件名顺序往后填（2 排在 10 前面）。
async function uploadMany(node, type, slot, fileList) {
    const all = Array.from(fileList || []);
    const files = all.filter((f) => fits(type, f));
    if (all.length && !files.length) return notify(`这里只能放${{ image: "图片", video: "视频", audio: "音频" }[type]}`);
    files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    const room = LIMITS[type] - slot + 1;
    if (files.length > room) notify(`后面只剩 ${room} 张卡片，多出的 ${files.length - room} 个文件没有上传`, "warn");
    for (const [index, file] of files.slice(0, room).entries()) await uploadOne(node, type, slot + index, file);
}

function chooseFiles(node, type, slot) {
    const input = element("input");
    input.type = "file";
    input.multiple = true;
    input.accept = ACCEPT[type];
    input.addEventListener("change", () => uploadMany(node, type, slot, input.files), { once: true });
    input.click();
}

// ---------------------------------------------------------------- 截取与试听

function clock(text) {
    const parts = text.trim().split(":");
    if (parts.length > 3 || !parts.every((p) => /^\d+(\.\d+)?$/.test(p))) return NaN;
    return parts.reduce((total, part) => total * 60 + Number(part), 0);
}

function formatClock(seconds) {
    const minutes = Math.floor(seconds / 60);
    const rest = Math.round((seconds - minutes * 60) * 1000) / 1000;
    return `${String(minutes).padStart(2, "0")}:${rest < 10 ? "0" : ""}${rest}`;
}

// 返回规范写法；写错时返回 null。
function normalizeTrim(text) {
    const value = String(text || "").replaceAll("：", ":").replace(/[－—–]/g, "-").trim();
    if (!value) return WHOLE;
    const parts = value.split("-");
    if (parts.length !== 2) return null;
    const [start, end] = parts.map(clock);
    if (Number.isNaN(start) || Number.isNaN(end) || (end && end <= start)) return null;
    return `${formatClock(start)}-${formatClock(end)}`;
}

function stopPreview(node) {
    const playing = node.__m2Playing;
    if (!playing) return;
    node.__m2Playing = null;
    clearInterval(playing.timer);
    playing.media.pause();
    playing.media.removeAttribute("src");
    playing.media.remove();
    playing.button.textContent = "▶";
}

function togglePreview(node, type, slot, button) {
    const same = node.__m2Playing?.button === button;
    stopPreview(node);
    const item = findItem(node, type, slot);
    if (same || !item) return;
    const [start, end] = (item.trim || WHOLE).split("-").map(clock);
    const media = element(type, "fh-m2-preview is-playing");
    if (type === "video") node.__m2Cells[`${type}${slot}`].append(media);
    const playing = { media, button, timer: null };
    node.__m2Playing = playing;
    button.textContent = "■";
    const finish = () => { if (node.__m2Playing === playing) stopPreview(node); };
    media.addEventListener("loadedmetadata", async () => {
        const until = end > 0 ? Math.min(end, media.duration) : media.duration;
        if (start >= media.duration) { notify("截取起点超出了素材长度"); return finish(); }
        media.currentTime = start;
        try {
            await media.play();
            if (node.__m2Playing === playing) playing.timer = setInterval(() => { if (media.currentTime >= until) finish(); }, 40);
        } catch { finish(); }
    }, { once: true });
    media.addEventListener("ended", finish, { once: true });
    media.addEventListener("error", () => { if (node.__m2Playing === playing) notify("浏览器放不了这个格式，但不影响生成", "warn"); finish(); }, { once: true });
    media.src = viewUrl(item);
}

// ---------------------------------------------------------------- 素材面板

function reorderPayload(event) {
    if (!Array.from(event.dataTransfer?.types || []).includes(REORDER_MIME)) return null;
    try { return JSON.parse(event.dataTransfer.getData(REORDER_MIME)); } catch { return {}; } // dragover 阶段读不到内容
}

function createCell(node, type, slot) {
    const cell = element("div", `fh-m2-slot is-${type}`);
    cell.tabIndex = 0;
    cell.setAttribute("role", "button");
    const open = (event) => {
        event.preventDefault();
        stop(event);
        if (!cell.classList.contains("is-uploading")) chooseFiles(node, type, slot);
    };
    cell.addEventListener("click", open);
    cell.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") open(event); });
    cell.addEventListener("dragstart", (event) => {
        if (!findItem(node, type, slot)) return event.preventDefault();
        stop(event);
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(REORDER_MIME, JSON.stringify({ node: String(node.id), type, slot }));
    });
    cell.addEventListener("dragover", (event) => { event.preventDefault(); stop(event); cell.classList.add("is-dragover"); });
    cell.addEventListener("dragleave", () => cell.classList.remove("is-dragover"));
    cell.addEventListener("drop", (event) => {
        event.preventDefault();
        stop(event);
        cell.classList.remove("is-dragover");
        const payload = reorderPayload(event);
        if (!payload) return void uploadMany(node, type, slot, event.dataTransfer?.files);
        if (payload.node === String(node.id) && payload.type === type && payload.slot !== slot) moveItem(node, type, payload.slot, slot);
    });
    return cell;
}

function createTrim(node, type, slot) {
    const row = element("div", "fh-m2-trim");
    const input = element("input", "fh-m2-trim-input");
    input.type = "text";
    input.title = "截取范围 分:秒-分:秒，00:00-00:00 表示用整段";
    input.addEventListener("keydown", (event) => { stop(event); if (event.key === "Enter") input.blur(); });
    input.addEventListener("change", () => {
        const item = findItem(node, type, slot);
        const trim = normalizeTrim(input.value);
        if (trim === null) notify("截取范围写法不对，例如 00:03-00:08");
        if (item && trim !== null) setItem(node, type, slot, { ...item, trim });
        else input.value = item?.trim || WHOLE;
    });
    const button = element("button", "fh-m2-play", "▶");
    button.type = "button";
    button.title = "预览选中的片段";
    button.addEventListener("click", (event) => { event.preventDefault(); stop(event); togglePreview(node, type, slot, button); });
    row.append(input, button);
    node.__m2Trims[`${type}${slot}`] = { input, button };
    return row;
}

function renderGallery(node) {
    if (!node.__m2Cells) return;
    stopPreview(node);
    const items = new Map(readItems(node).map((i) => [`${i.type}${i.slot}`, i]));
    for (const type of Object.keys(LIMITS)) {
        for (let slot = 1; slot <= LIMITS[type]; slot += 1) {
            const key = `${type}${slot}`;
            const item = items.get(key);
            const cell = node.__m2Cells[key];
            cell.replaceChildren();
            cell.classList.toggle("has-media", Boolean(item));
            cell.draggable = Boolean(item);
            cell.title = item ? `@${TAGS[type]}${slot}  ${item.filename}\n点击更换，拖动可调换位置` : "点击或拖入文件，可一次放多个";
            cell.setAttribute("aria-label", item ? `${TAGS[type]}${slot} ${item.filename}` : `上传 ${TAGS[type]}${slot}`);
            if (item && type !== "audio") {
                const preview = element(type === "image" ? "img" : "video", "fh-m2-preview");
                if (type === "video") { preview.muted = true; preview.preload = "metadata"; preview.playsInline = true; }
                preview.draggable = false;
                preview.src = viewUrl(item) + (type === "video" ? "#t=0.1" : "");
                cell.append(preview);
            }
            cell.append(element("span", "fh-m2-badge", String(slot)));
            cell.append(element("span", "fh-m2-status", item ? item.filename : "点击或拖入"));
            if (item) {
                const clear = element("button", "fh-m2-clear", "×");
                clear.type = "button";
                clear.title = "移除这个素材";
                clear.addEventListener("click", (event) => { event.preventDefault(); stop(event); setItem(node, type, slot, null); });
                cell.append(clear);
            }
            const trim = node.__m2Trims[key];
            if (trim) {
                trim.input.value = item?.trim || WHOLE;
                trim.input.disabled = trim.button.disabled = !item;
            }
        }
    }
}

function hideWidget(widget) {
    if (!widget) return;
    widget.hidden = true;
    widget.options = { ...widget.options, hidden: true };
    widget.computeSize = () => [0, -4];
}

function addPanel(node, name, content, minHeight, afterName) {
    for (const type of ["pointerdown", "mousedown", "dblclick", "contextmenu"]) content.addEventListener(type, stop);
    const widget = node.addDOMWidget(name, name, content, { serialize: false, margin: 0, getMinHeight: () => minHeight });
    widget.serialize = false;
    const after = node.widgets.findIndex((w) => w.name === afterName);
    const own = node.widgets.indexOf(widget);
    if (after >= 0 && own > after + 1) {
        node.widgets.splice(own, 1);
        node.widgets.splice(after + 1, 0, widget);
    }
    return widget;
}

function setupMedia(node) {
    if (node.__m2Cells) return;
    hideWidget(widgetOf(node, "media_json"));
    node.__m2Cells = {};
    node.__m2Trims = {};
    const gallery = element("div", "fh-m2-gallery");
    for (const type of Object.keys(LIMITS)) {
        const section = element("section", `fh-m2-section is-${type}`);
        const grid = element("div", `fh-m2-grid is-${type}`);
        for (let slot = 1; slot <= LIMITS[type]; slot += 1) {
            const cell = createCell(node, type, slot);
            node.__m2Cells[`${type}${slot}`] = cell;
            grid.append(cell);
        }
        section.append(element("div", "fh-m2-heading", TITLES[type]), grid);
        if (type !== "image") {
            const trims = element("div", "fh-m2-grid is-trim");
            for (let slot = 1; slot <= LIMITS[type]; slot += 1) trims.append(createTrim(node, type, slot));
            section.append(trims);
        }
        gallery.append(section);
    }
    addPanel(node, "magi2_gallery", gallery, PANEL_MIN_HEIGHT, "media_json");
    node.setSize([Math.max(440, node.size[0]), Math.max(MEDIA_NODE_HEIGHT, node.size[1])]);
    renderGallery(node);
}

// ---------------------------------------------------------------- @ 引用菜单
// 素材在连着的媒体节点里。监听放在 document 上：经典节点和新版（Vue）节点的提示词框都是普通 textarea。

let menu = null;

function promptNode(textarea) {
    if (textarea?.tagName !== "TEXTAREA") return null;
    const graph = app.canvas?.graph || app.graph;
    const id = textarea.closest?.("[data-node-id]")?.dataset.nodeId;
    if (id !== undefined) {
        const node = graph?.getNodeById?.(id) || graph?.getNodeById?.(Number(id));
        return node?.type === MAIN ? node : null;
    }
    return graph?._nodes?.find((n) => {
        const widget = n.type === MAIN && widgetOf(n, "prompt");
        return widget && (widget.element === textarea || widget.inputEl === textarea);
    }) || null;
}

/** 顺着 media 连线找到媒体节点，中间可以隔着转接点。 */
function mediaNode(node) {
    let current = node, slot = node.inputs?.findIndex((i) => i.name === "media") ?? -1;
    for (let hops = 0; slot >= 0 && hops < 20; hops += 1) {
        const source = current.getInputNode?.(slot);
        if (!source || source.type === MEDIA) return source || null;
        if (source.type !== "Reroute") return null;
        [current, slot] = [source, 0];
    }
    return null;
}

function closeMenu() {
    menu?.box.remove();
    menu = null;
}

function insertMention(item) {
    const { textarea, start } = menu;
    const caret = textarea.selectionStart;
    const tag = `@${TAGS[item.type]}${item.slot} `;
    closeMenu();
    textarea.focus();
    textarea.setRangeText(tag, start, caret, "end");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

function highlight(index) {
    menu.index = (index + menu.items.length) % menu.items.length;
    menu.rows.forEach((row, i) => row.classList.toggle("is-active", i === menu.index));
    menu.rows[menu.index].scrollIntoView({ block: "nearest" });
}

function updateMenu(textarea) {
    const main = promptNode(textarea);
    const node = main && mediaNode(main);
    const before = textarea?.value?.slice(0, textarea.selectionStart) ?? "";
    const match = node && /@([A-Za-z]*\d*)$/.exec(before);
    if (!match || /[A-Za-z0-9_.@]/.test(before[match.index - 1] || "")) return closeMenu();
    const query = match[1].toLowerCase();
    const items = readItems(node).filter((i) => `${i.type}${i.slot}`.startsWith(query));
    closeMenu();
    if (!items.length) return;
    // 已经完整写好一个标签时不再弹出，免得回车被菜单截走
    if (items.length === 1 && `${items[0].type}${items[0].slot}` === query) return;
    const box = element("div", "fh-m2-menu");
    const rows = items.map((item) => {
        const row = element("div", "fh-m2-menu-row");
        if (item.type === "image") {
            const thumb = element("img");
            thumb.src = viewUrl(item);
            row.append(thumb);
        } else row.append(element("i", "", item.type === "video" ? "▶" : "♪"));
        row.append(element("b", "", `@${TAGS[item.type]}${item.slot}`), element("span", "", item.filename));
        row.addEventListener("pointerdown", (event) => { event.preventDefault(); stop(event); insertMention(item); });
        return row;
    });
    box.append(...rows);
    document.body.append(box);
    const rect = textarea.getBoundingClientRect();
    const below = rect.bottom + box.offsetHeight + 8 < innerHeight;
    box.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - box.offsetWidth - 8))}px`;
    box.style.top = `${below ? rect.bottom + 4 : Math.max(8, rect.top - box.offsetHeight - 4)}px`;
    menu = { box, rows, items, textarea, start: match.index, index: 0 };
    highlight(0);
}

function installMentions() {
    document.addEventListener("input", (event) => { if (event.target?.tagName === "TEXTAREA" && !event.isComposing) updateMenu(event.target); }, true);
    document.addEventListener("keydown", (event) => {
        if (!menu || event.target !== menu.textarea || event.isComposing) return;
        const action = {
            ArrowDown: () => highlight(menu.index + 1),
            ArrowUp: () => highlight(menu.index - 1),
            Enter: () => insertMention(menu.items[menu.index]),
            Tab: () => insertMention(menu.items[menu.index]),
            Escape: closeMenu,
        }[event.key];
        if (!action) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        action();
    }, true);
    document.addEventListener("pointerdown", (event) => { if (menu && !menu.box.contains(event.target)) closeMenu(); }, true);
    document.addEventListener("wheel", (event) => { if (menu && !menu.box.contains(event.target)) closeMenu(); }, { capture: true, passive: true });
}

// ---------------------------------------------------------------- 三级内存面板

const TIER_NAMES = { vram: "显存", ram: "内存", disk: "硬盘" };
const gb = (bytes) => (bytes / 1024 ** 3).toFixed(1);

function planRequest(node) {
    const value = (name) => widgetOf(node, name)?.value;
    const body = {
        model: value("model"), tier_mode: value("tier_mode"),
        vram_reserve_gb: value("vram_reserve_gb"), ram_reserve_gb: value("ram_reserve_gb"),
    };
    // 有连着的生成节点就按它的分辨率和时长估算，中间可以隔着 LoRA 节点
    const queue = [node], seen = new Set(queue);
    while (queue.length) {
        const current = queue.shift();
        if (current.type === MAIN) {
            body.output = Object.fromEntries(["aspect", "resolution", "seconds", "fps"].map((n) => [n, widgetOf(current, n)?.value]));
            break;
        }
        for (const id of current.outputs?.[0]?.links || []) {
            const link = node.graph?.links?.get?.(id) || node.graph?.links?.[id];
            const target = link && node.graph.getNodeById(link.target_id);
            if (!target || ![MAIN, LORA].includes(target.type) || seen.has(target)) continue;
            seen.add(target);
            queue.push(target);
        }
    }
    return body;
}

async function post(path, body) {
    const response = await api.fetchApi(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
    return data;
}

async function refreshPlan(node) {
    const ui = node.__m2Tier;
    if (!ui) return;
    const ticket = (ui.ticket = (ui.ticket || 0) + 1);
    try {
        const plan = await post("/feihou_magi2/plan", planRequest(node));
        if (ticket !== ui.ticket) return; // 已经有更新的请求
        ui.bar.replaceChildren(...plan.tiers.map((tier, index) => {
            const cell = element("i", `is-${tier}`);
            cell.title = `第 ${index} 层：${TIER_NAMES[tier]}`;
            return cell;
        }));
        const { counts, hardware } = plan;
        ui.title.textContent = plan.running ? "40 层放在哪里（正在生成，实际）" : "40 层放在哪里（预估）";
        const read = plan.read_seconds == null ? "" : `，约 ${plan.read_seconds.toFixed(0)} 秒`;
        ui.legend.replaceChildren(
            element("span", "is-vram", `显存 ${counts.vram} 层 · ${gb(plan.vram_used)} GB`),
            element("span", "is-ram", `内存 ${counts.ram} 层 · ${gb(plan.ram_used)} GB`),
            element("span", "is-disk", `硬盘 ${counts.disk} 层 · 每步读 ${gb(plan.disk_per_step)} GB${read}`),
        );
        const note = plan.problem || plan.warnings[0] || "";
        ui.note.textContent = note
            || (plan.running ? "这是本次生成正在用的分配，生成结束后恢复预估。"
                : `空闲显存 ${gb(hardware.vram_free)} GB，可用内存 ${gb(hardware.ram_free)} GB。生成前会按当时的空闲量重算。`);
        ui.note.classList.toggle("is-warning", Boolean(note));
        ui.root.title = [plan.problem, plan.text].filter(Boolean).join("\n\n");
    } catch (error) {
        if (ticket !== ui.ticket) return;
        ui.note.textContent = error.message;
        ui.note.classList.add("is-warning");
    }
}

/** 开始计算和生成结束时自动刷新，面板不会停在旧数字上。 */
function followRuns() {
    let last = null;
    const refresh = () => { for (const node of app.graph?._nodes || []) if (node.type === LOADER) node.__m2RefreshPlan?.(); };
    api.addEventListener("progress", ({ detail }) => {
        const step = `${detail?.prompt_id}/${detail?.node}`;
        if (step === last) return;
        last = step;
        refresh();
    });
    for (const name of ["execution_success", "execution_error", "execution_interrupted"]) {
        api.addEventListener(name, () => { last = null; refresh(); });
    }
}

/** 0.3.2 在“模型”后面多存了两个已取消的选项，去掉它们。更早的版本多存的都在最后，不影响。 */
function currentValues(values) {
    return Array.isArray(values) && typeof values[5] === "string" ? [values[0], ...values.slice(3)] : values;
}

function setupLoader(node) {
    if (node.__m2Tier) return;
    const configure = node.configure;
    node.configure = function (info) {
        return configure.call(this, { ...info, widgets_values: currentValues(info?.widgets_values) });
    };
    const root = element("div", "fh-m2-tier");
    const head = element("div", "fh-m2-tier-head");
    const refresh = element("button", "", "刷新");
    const speed = element("button", "", "测硬盘速度");
    refresh.type = speed.type = "button";
    speed.title = "从模型文件里读最多 2 GB 来测速，不写入任何数据";
    refresh.title = "重新读取显存和内存的空闲量，再算一次";
    const title = element("b", "", "40 层放在哪里（预估）");
    title.title = "模型共 40 层，每个色块是一层。放在显存最快，内存其次，硬盘最慢；真正生成前会按当时的空闲量重新算";
    head.append(title, refresh, speed);
    const ui = { root, title, bar: element("div", "fh-m2-tier-bar"), legend: element("div", "fh-m2-tier-legend"), note: element("div", "fh-m2-tier-note", "读取中…") };
    root.append(head, ui.bar, ui.legend, ui.note);
    node.__m2Tier = ui;
    refresh.addEventListener("click", () => refreshPlan(node));
    speed.addEventListener("click", async () => {
        speed.disabled = true;
        speed.textContent = "测速中…";
        try {
            const { speed: bytes } = await post("/feihou_magi2/disk_speed", planRequest(node));
            notify(`模型所在硬盘实测读取 ${(bytes / 1e9).toFixed(1)} GB/s`, "success");
            await refreshPlan(node);
        } catch (error) {
            notify(error.message);
        } finally {
            speed.disabled = false;
            speed.textContent = "测硬盘速度";
        }
    });
    addPanel(node, "magi2_tiers", root, TIER_MIN_HEIGHT, "ram_reserve_gb");
    node.setSize([Math.max(400, node.size[0]), Math.max(LOADER_NODE_HEIGHT, node.size[1])]);
    let timer = null;
    const later = () => { clearTimeout(timer); timer = setTimeout(() => refreshPlan(node), 300); };
    for (const name of ["model", "tier_mode", "vram_reserve_gb", "ram_reserve_gb"]) {
        const widget = widgetOf(node, name);
        if (!widget) continue;
        const original = widget.callback;
        widget.callback = function (...args) {
            const result = original?.apply(this, args);
            node.__m2RefreshPlan();
            return result;
        };
    }
    // 整数显示成 0、2，小数显示成 2.5
    const reserves = ["vram_reserve_gb", "ram_reserve_gb"].map((name) => widgetOf(node, name)).filter(Boolean);
    node.__m2RefreshPlan = () => {
        for (const widget of reserves) widget.options.precision = Number.isInteger(widget.value) ? 0 : 1;
        later();
    };
    node.__m2RefreshPlan();
}

// ---------------------------------------------------------------- 样式

const STYLE = `
.fh-m2-gallery, .fh-m2-tier { box-sizing: border-box; padding: 4px 10px; color: var(--input-text, #ddd); font: 11px/1.4 system-ui, "Segoe UI", sans-serif; }
.fh-m2-gallery, .fh-m2-tier { height: 100%; min-height: 0; }
.fh-m2-gallery { display: flex; flex-direction: column; gap: 8px; }
.fh-m2-section { display: flex; flex-direction: column; gap: 4px; min-height: 0; }
.fh-m2-section.is-image { flex: 3 0 auto; }
.fh-m2-section.is-video { flex: 1 0 auto; }
.fh-m2-section.is-audio { flex: .4 0 auto; }
.fh-m2-heading { font-size: 10px; font-weight: 650; line-height: 16px; opacity: .6; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.fh-m2-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; }
.fh-m2-grid:not(.is-trim) { flex: 1 0 auto; grid-auto-rows: minmax(48px, 1fr); }
.fh-m2-grid.is-audio:not(.is-trim) { grid-auto-rows: minmax(34px, 1fr); }
.fh-m2-slot { position: relative; min-width: 0; overflow: hidden; box-sizing: border-box; border: 1px dashed rgba(128,128,128,.45); border-radius: 7px; background: rgba(128,128,128,.08); cursor: pointer; transition: border-color .12s, background-color .12s; }
.fh-m2-slot:hover, .fh-m2-slot:focus-visible, .fh-m2-slot.is-dragover { border-color: rgba(0,226,187,.7); background: rgba(0,226,187,.09); outline: none; }
.fh-m2-slot.has-media { border-style: solid; }
.fh-m2-slot.is-uploading { opacity: .5; cursor: wait; }
.fh-m2-preview { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: center top; background: #111; pointer-events: none; }
.fh-m2-badge { position: absolute; left: 4px; top: 4px; min-width: 17px; height: 17px; border-radius: 5px; background: rgba(0,0,0,.68); color: #fff; font: 700 9px/17px Consolas, monospace; text-align: center; pointer-events: none; }
.fh-m2-status { position: absolute; left: 4px; right: 4px; bottom: 4px; overflow: hidden; padding: 0 4px; border-radius: 4px; font-size: 9px; line-height: 14px; text-align: center; text-overflow: ellipsis; white-space: nowrap; pointer-events: none; opacity: .6; }
.fh-m2-slot.has-media .fh-m2-status { background: rgba(0,0,0,.62); color: #fff; opacity: 1; }
.fh-m2-clear { position: absolute; right: 4px; top: 4px; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 5px; background: rgba(0,0,0,.7); color: #fff; font: 700 14px/1 system-ui; cursor: pointer; }
.fh-m2-clear:hover, .fh-m2-clear:focus-visible { background: rgba(212,70,70,.9); outline: none; }
.fh-m2-trim { display: flex; gap: 3px; min-width: 0; }
.fh-m2-trim-input { flex: 1; min-width: 0; height: 24px; box-sizing: border-box; padding: 1px 5px; border: 1px solid rgba(128,128,128,.4); border-radius: 4px; background: var(--comfy-input-bg, #222); color: inherit; font: 10px Consolas, monospace; outline: none; }
.fh-m2-trim-input:focus { border-color: rgba(79,150,255,.9); }
.fh-m2-play, .fh-m2-tier button { border: 1px solid rgba(128,128,128,.4); border-radius: 4px; background: var(--comfy-input-bg, #222); color: inherit; font-size: 11px; cursor: pointer; }
.fh-m2-play { flex: 0 0 24px; height: 24px; padding: 0; }
.fh-m2-trim-input:disabled, .fh-m2-play:disabled, .fh-m2-tier button:disabled { opacity: .42; cursor: not-allowed; }
.fh-m2-menu { position: fixed; z-index: 10000; min-width: 220px; max-width: 360px; max-height: 260px; overflow-y: auto; padding: 4px; border: 1px solid rgba(128,128,128,.4); border-radius: 8px; background: var(--comfy-menu-bg, #1f2126); color: var(--input-text, #ddd); box-shadow: 0 10px 30px rgba(0,0,0,.45); font: 12px/1.4 system-ui, "Segoe UI", sans-serif; }
.fh-m2-menu-row { display: flex; align-items: center; gap: 8px; padding: 4px 6px; border-radius: 5px; cursor: pointer; }
.fh-m2-menu-row.is-active, .fh-m2-menu-row:hover { background: rgba(0,226,187,.16); }
.fh-m2-menu-row img, .fh-m2-menu-row i { width: 28px; height: 28px; flex: 0 0 28px; border-radius: 4px; object-fit: cover; line-height: 28px; text-align: center; font-style: normal; }
.fh-m2-menu-row span { overflow: hidden; opacity: .6; text-overflow: ellipsis; white-space: nowrap; }
.fh-m2-tier { display: flex; flex-direction: column; gap: 6px; }
.fh-m2-tier-head { display: flex; align-items: center; gap: 6px; }
.fh-m2-tier-head b { flex: 1; }
.fh-m2-tier button { height: 22px; padding: 0 8px; }
.fh-m2-tier-bar { display: flex; gap: 1px; height: 18px; }
.fh-m2-tier-bar i { flex: 1; border-radius: 2px; background: rgba(128,128,128,.3); }
.fh-m2-tier i.is-vram, .fh-m2-tier-legend .is-vram::before { background: #00c9a7; }
.fh-m2-tier i.is-ram, .fh-m2-tier-legend .is-ram::before { background: #4f96ff; }
.fh-m2-tier i.is-disk, .fh-m2-tier-legend .is-disk::before { background: #e0a030; }
.fh-m2-tier-legend { display: grid; gap: 1px; }
.fh-m2-tier-legend span::before { content: ""; display: inline-block; width: 8px; height: 8px; margin-right: 6px; border-radius: 2px; }
.fh-m2-tier-note { flex: 1 1 0; min-height: 0; overflow-y: auto; opacity: .7; white-space: pre-wrap; }
.fh-m2-tier-note.is-warning { color: #e8a33d; opacity: 1; }
`;

app.registerExtension({
    name: "FeiHou.EasyMAGI2",
    setup() {
        const style = element("style", "", STYLE);
        document.head.append(style);
        installMentions();
        followRuns();
    },
    nodeCreated(node) {
        if (node.comfyClass === MEDIA) setupMedia(node);
        else if (node.comfyClass === LOADER) setupLoader(node);
        else return;
        // 打开工作流、粘贴和撤销时，控件值在 nodeCreated 之后才写回
        const configured = node.onConfigure;
        node.onConfigure = function (...args) {
            const result = configured?.apply(this, args);
            renderGallery(this);
            this.__m2RefreshPlan?.();
            return result;
        };
        const removed = node.onRemoved;
        node.onRemoved = function (...args) {
            stopPreview(this);
            closeMenu();
            return removed?.apply(this, args);
        };
        const connected = node.onConnectionsChange;
        node.onConnectionsChange = function (...args) {
            const result = connected?.apply(this, args);
            this.__m2RefreshPlan?.();
            return result;
        };
    },
});
