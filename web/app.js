"use strict";
const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const obj = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const words = (value) => String(value).replaceAll("_", " ").replaceAll("-", " ");
const metric = (value, digits = 0) => typeof value === "number" && Number.isFinite(value) ? value.toLocaleString(undefined, { maximumFractionDigits: digits }) : "Unknown";
const duration = (ms) => typeof ms === "number" && Number.isFinite(ms) ? metric(ms / 1000, 1) + " s" : "Unknown";
let config, selected, snapshot, activeId, busy = false, actionEntry, reportSignature, stateSignature;
let artifactItems = [];
let listSignature, artifactSignature, childSignature, liveKeys;
let eventStream, latestSnapshot;
let armsDraftReady = false;
const ARMS_DRAFT_KEY = "codex-ab.arms.v1";
const MEKUGI_TOGGLES = [
  ["deduplicate-output", "Deduplicate output and attachments"],
  ["child-reply-summary", "Show child-authored reply summaries"],
];
const MEKUGI_VALUES = ["timeout", "stream-idle-timeout"];
const ATTEMPT_STATUS = { started: "Running", stopped: "Finished", failed: "Failed" };
const TONES = { stopped: "positive", complete: "positive", failed: "negative", canceled: "negative" };
const QUALITY_ASPECT_KEYS = ["simplicity", "performance", "approach"];
function executionStatus(attempt, result) {
  attempt = obj(attempt); result = obj(result);
  if (!attempt.status) return ["Not started", ""];
  const facts = [result.timed_out ? "timed out" : result.canceled ? "canceled" : typeof result.exit_code === "number" ? "exit " + result.exit_code : "",
    typeof result.agent_elapsed_ms === "number" ? duration(result.agent_elapsed_ms) : ""].filter(Boolean);
  return [[ATTEMPT_STATUS[attempt.status] || words(attempt.status), ...facts].join(" · "), TONES[attempt.status] || ""];
}
function setupLabels(data) {
  if (!data.state && !data.report) return {};
  return { stock: "Setup unavailable", current: "Setup unavailable", ...obj(data.arm_labels), ...obj(obj(data.report).arm_labels) };
}
function displayName(value, names) {
  const text = String(value ?? "");
  return Object.hasOwn(names, text) ? names[text] : text.replace(/\bcandidate[-_ ](\d+)\b/gi, (_, number) => names["candidate-" + number] || "Unmapped setup");
}
function assessmentNames(value, names) {
  const order = obj(value).presentation;
  return Array.isArray(order) ? { ...names, ...Object.fromEntries(order.map((arm, index) => ["candidate-" + (index + 1), names[arm] || "Unmapped setup"])) } : names;
}
function semanticNames(key, passes, names) {
  const pass = (Array.isArray(passes) ? passes : []).find((item) => key === `pass-${item.pass}` || key === `pass-${item.pass}-existing`);
  return assessmentNames(pass, names);
}
function field(label, name, value = "", type = "text", hint = "", prefix = "f") {
  const id = prefix + "-" + name;
  return '<div class="field"><label for="' + id + '">' + esc(label) + '</label><input id="' + id + '" name="' + esc(name) + '" type="' + type + '" value="' + esc(value) + '" spellcheck="false">' + (hint ? '<p class="hint">' + esc(hint) + '</p>' : "") + "</div>";
}
function sourceHint(task) {
  return task.repository ? "Local Git checkout. A missing checkout is cloned from " + task.repository + " during preparation." : "Local Git checkout.";
}
function select(label, name, options, value = "", hint = "", prefix = "f") {
  const id = prefix + "-" + name;
  return '<div class="field"><label for="' + id + '">' + esc(label) + '</label><select id="' + id + '" name="' + esc(name) + '">' + options.map(([key, text]) => '<option value="' + esc(key) + '"' + (key === value ? " selected" : "") + ">" + esc(text) + "</option>").join("") + "</select>" + (hint ? '<p class="hint">' + esc(hint) + '</p>' : "") + "</div>";
}
function check(label, name, prefix = "f", checked = false) {
  return '<label class="check"><input id="' + prefix + "-" + name + '" type="checkbox" name="' + name + '"' + (checked ? " checked" : "") + '>' + esc(label) + "</label>";
}
function formOptions(form) {
  const options = {};
  for (const [key, value] of new FormData(form)) if (String(value).trim()) options[key] = value;
  for (const checkbox of form.querySelectorAll('input[type="checkbox"][name]')) {
    if (checkbox.checked && !checkbox.disabled) options[checkbox.name] = true;
    else delete options[checkbox.name];
  }
  return options;
}
async function api(path, body) {
  const response = await fetch("/api/" + path, body === undefined ? { cache: "no-store" } : { method: "POST", headers: { "Content-Type": "application/json", "x-codex-ab-token": config.token }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Local service request failed");
  return data;
}
function showNotice(id, text, error = false) {
  const element = $(id);
  element.hidden = false;
  element.textContent = text;
  element.classList.toggle("error", error);
}
function sharedFields() {
  const d = config.defaults;
  return field("Setup repository / home", "current-home", d["current-home"])
    + field("Runtime home (optional)", "runtime-home", "", "text", "Installed tools and runtime supplements; defaults to the setup home.")
    + field("Container image", "image", d.image)
    + field("Codex authentication file", "auth-file", d["auth-file"])
    + field("Mekugi source", "mekugi-source", d["mekugi-source"])
    + field("Mekugi executable", "mekugi-bin", d["mekugi-bin"])
    + field("Captured Mekugi build", "mekugi-build")
    + field("Bun executable (optional)", "bun-bin")
    + field("Docker executable", "docker-bin", d["docker-bin"])
    + field("Output parent (optional)", "output-parent");
}
let customArmIndex = 0, activeArm;
const armKey = index => index === 0 ? "stock" : index === 1 ? "current" : "arm-" + (index + 1);
const armElements = () => [...$("custom-arms").children];
const armInput = (row, name) => row.querySelector('[data-setting="' + name + '"]');
const armValue = (row, name) => armInput(row, name).value;
function customArmRows() {
  return armElements().map(row => ({ launcher: armValue(row, "launcher"), setup_commit: armValue(row, "setup") === "stock" ? "stock" : armValue(row, "setup") === "current" ? "worktree" : armValue(row, "revision") }));
}
function importedArmRows() {
  return armElements().flatMap((row, i) => armValue(row, "source") === "import" ? [{ target_arm: armKey(i), run_dir: armValue(row, "import-directory").trim(), arm: armValue(row, "import-arm").trim() }] : []);
}
function profileList() {
  return Array.isArray(config?.profiles) && config.profiles.length
    ? config.profiles
    : [{ id: null, providerId: "openai", isDefault: true }];
}
function profileChoices() {
  const list = profileList();
  const counts = new Map();
  for (const item of list) counts.set(item.providerId, (counts.get(item.providerId) || 0) + 1);
  const profiles = list.map(item => {
    const duplicate = (counts.get(item.providerId) || 0) > 1;
    return [item.id ?? "", duplicate && item.id ? item.providerId + " (" + item.id + ")" : item.providerId];
  });
  return [...profiles, ["@agy", "Antigravity (AGY)"], ["@gemini-web", "Gemini Web"]];
}
function profileMeta(id) {
  return profileList().find(item => (item.id ?? "") === (id || ""));
}
function syncArmProfile(row, resetModel = false) {
  const profileSelect = armInput(row, "profile");
  const modelSelect = armInput(row, "model");
  const effortSelect = armInput(row, "reasoning-effort");
  const hint = row.querySelector(".profile-hint");
  const supported = armValue(row, "launcher") === "mekugi" && $("f-preset").value !== "duplicate-output";
  for (const option of profileSelect.options) if (option.value.startsWith("@")) option.hidden = !supported;
  if (!supported && profileSelect.value.startsWith("@")) profileSelect.selectedIndex = 0;
  const native = profileSelect.value.startsWith("@");
  for (const input of [modelSelect, effortSelect]) input.closest(".field").hidden = native;
  const providerModel = armInput(row, "provider-model");
  providerModel.closest(".field").hidden = !native;
  providerModel.disabled = !native;
  providerModel.closest(".arm-model-row").classList.toggle("has-profile", !native);
  if (resetModel) providerModel.value = "";
  providerModel.closest(".field").querySelector("label").textContent = profileSelect.value === "@gemini-web" ? "Gemini Web mode (number)" : "AGY model ID";
  const selected = profileMeta(profileSelect.value);
  if (hint) {
    hint.textContent = selected?.baseUrl || "";
    hint.hidden = !selected?.baseUrl;
  }
  const previous = modelSelect.value;
  const options = [];
  if (selected?.model && !config.models.some(item => item.id === selected.model)) {
    options.push([selected.model, selected.model]);
  }
  for (const item of config.models) options.push([item.id, item.title]);
  if (!resetModel && previous && !options.some(([id]) => id === previous)) {
    options.unshift([previous, previous]);
  }
  modelSelect.innerHTML = options.map(([key, text]) => '<option value="' + esc(key) + '">' + esc(text) + "</option>").join("");
  if (resetModel) {
    modelSelect.value = selected?.model || (options.some(([id]) => id === previous) ? previous : config.defaults.model);
    if (selected?.reasoningEffort && config.reasoningEfforts.includes(selected.reasoningEffort)) {
      effortSelect.value = selected.reasoningEffort;
    }
  } else {
    modelSelect.value = options.some(([id]) => id === previous) ? previous : (selected?.model || config.defaults.model);
  }
}
function refreshProfilePickers() {
  const choices = profileChoices();
  for (const row of armElements()) {
    const select = armInput(row, "profile");
    if (!select) continue;
    const current = select.value;
    const options = [...choices];
    if (current && !options.some(([id]) => id === current)) options.push([current, current]);
    select.innerHTML = options.map(([key, text]) => '<option value="' + esc(key) + '">' + esc(text) + "</option>").join("");
    select.value = current;
    syncArmProfile(row, false);
  }
}
function armSettings(row) {
  const settings = { ...row.originalSettings,
    model: armValue(row, "model"), reasoning_effort: armValue(row, "reasoning-effort"),
    cpus: armValue(row, "cpus"), memory: armValue(row, "memory"), timeout_seconds: Number(armValue(row, "run-timeout")),
    parallel_work: armInput(row, "parallel-work").checked,
  };
  delete settings.provider; delete settings.profile; delete settings.auto_compact_limit; delete settings.mekugi_flags; delete settings.skills;
  const profile = armInput(row, "profile") && !armInput(row, "profile").disabled ? armValue(row, "profile") : "";
  if (profile.startsWith("@")) {
    settings.provider = profile.slice(1);
    settings.model = armValue(row, "provider-model").trim();
    delete settings.reasoning_effort;
  } else if (profile) settings.profile = profile;
  if (armValue(row, "compact").trim()) settings.auto_compact_limit = Number(armValue(row, "compact"));
  if (!settings.provider && armValue(row, "launcher") === "mekugi") {
    settings.mekugi_flags = MEKUGI_TOGGLES.filter(([name]) => !armInput(row, name).disabled).map(([name]) => "--" + name + "=" + armInput(row, name).checked);
    for (const name of MEKUGI_VALUES) if (armValue(row, name).trim()) settings.mekugi_flags.push("--" + name + "=" + armValue(row, name).trim());
  }
  if (armValue(row, "source") !== "import" && Object.keys(row.skillOverrides).length) settings.skills = { ...row.skillOverrides };
  return settings;
}
function selectArm(row, focus = false) {
  activeArm = row;
  for (const panel of armElements()) {
    const selected = panel === row;
    panel.hidden = !selected;
    const tab = $(panel.dataset.tab);
    tab.setAttribute("aria-selected", String(selected)); tab.tabIndex = selected ? 0 : -1;
  }
  if (focus) $(row.dataset.tab).focus();
  loadArmSkills(row);
}
function saveArmsDraft() {
  if (!armsDraftReady) return;
  const draft = { preset: $("f-preset").value, evaluation: $("f-evaluation-mode").value,
    active: armElements().indexOf(activeArm), arms: armElements().map(row => ({
      fields: Object.fromEntries([...row.querySelectorAll("[data-setting]")].map(input =>
        [input.dataset.setting, input.type === "checkbox" ? input.checked : input.value])),
      skills: row.skillOverrides, originalSettings: row.originalSettings,
    })) };
  try { localStorage.setItem(ARMS_DRAFT_KEY, JSON.stringify(draft)); }
  catch { /* Storage may be unavailable; the live form remains usable. */ }
}
function restoreArmsDraft() {
  let draft;
  try { draft = JSON.parse(localStorage.getItem(ARMS_DRAFT_KEY)); } catch { return false; }
  if (!draft || !config.comparisons.some(item => item.id === draft.preset)
    || !Array.isArray(draft.arms) || draft.arms.length < 2
    || draft.arms.some(arm => !arm || !arm.fields || typeof arm.fields !== "object")) return false;
  $("f-preset").value = draft.preset;
  $("f-evaluation-mode").value = ["fresh", "reuse", "none"].includes(draft.evaluation) ? draft.evaluation : "fresh";
  $("custom-arms").replaceChildren(); $("arm-tabs").replaceChildren();
  for (const arm of draft.arms) {
    const row = addCustomArm(undefined, undefined, obj(arm.originalSettings));
    row.skillOverrides = Object.fromEntries(Object.entries(obj(arm.skills)).filter(([, value]) => typeof value === "boolean"));
    if (typeof arm.fields.launcher === "string") armInput(row, "launcher").value = arm.fields.launcher;
    const savedProfile = arm.fields.profile;
    if (typeof savedProfile === "string" && armInput(row, "profile")) {
      const profileSelect = armInput(row, "profile");
      if (savedProfile && ![...profileSelect.options].some(option => option.value === savedProfile)) profileSelect.add(new Option(savedProfile, savedProfile));
      profileSelect.value = savedProfile;
      syncArmProfile(row, false);
    }
    for (const input of row.querySelectorAll("[data-setting]")) {
      if (input.dataset.setting === "profile") continue;
      const value = arm.fields[input.dataset.setting];
      if (input.type === "checkbox" && typeof value === "boolean") input.checked = value;
      else if (typeof value === "string") {
        if (input.dataset.setting === "model" && ![...input.options].some(option => option.value === value)) input.add(new Option(value, value));
        input.value = value;
      }
    }
  }
  activeArm = armElements()[draft.active] || armElements()[0];
  updateCombination();
  // Baseline options depend on all imported rows having been restored first.
  armElements().forEach((row, index) => {
    const value = draft.arms[index].fields["evaluation-baseline"];
    if (typeof value === "string") armInput(row, "evaluation-baseline").value = value;
  });
  selectArm(activeArm);
  return true;
}
function addCustomArm(launcher = "mekugi", revision = "HEAD", settings = {}) {
  const index = ++customArmIndex, prefix = "arm-" + index;
  const row = document.createElement("div");
  row.id = prefix + "-panel"; row.className = "arm-panel"; row.setAttribute("role", "tabpanel");
  row.dataset.tab = prefix + "-tab"; row.setAttribute("aria-labelledby", row.dataset.tab);
  row.skillOverrides = { ...settings.skills }; row.originalSettings = settings;
  const task = config.tasks.find(item => item.id === $("f-task").value);
  const f = (label, name, value = "", type = "text", hint = "") => field(label, name, value, type, hint, prefix);
  const sel = (label, name, values, value) => select(label, name, values, value, "", prefix);
  const cb = (label, name, value = false) => check(label, name, prefix, value);
  row.innerHTML = '<div class="arm-heading"><button class="remove-arm" type="button">Remove arm</button></div><div class="grid arm-identity">'
    + sel("Candidate", "source", [["fresh", "Fresh run"], ["import", "Previous result"]], "fresh")
    + '<div class="fresh-identity">' + sel("Launcher", "launcher", [["codex", "Codex"], ["mekugi", "Mekugi"]], launcher) + '</div></div>'
    + '<div class="import-fields grid" hidden>' + f("Previous run directory", "import-directory") + f("Previous arm key", "import-arm", "current") + '<p class="imported-setup hint"></p></div>'
    + '<div class="fresh-fields"><div class="grid">'
    + sel("Guidance", "setup", [["stock", "Minimal"], ["current", "Current tracked setup"], ["revision", "Setup commit"]], revision === "worktree" ? "current" : ["stock", "current"].includes(revision) ? revision : "revision")
    + f("Setup revision", "revision", ["stock", "current"].includes(revision) ? "HEAD" : revision)
    + '</div><div class="grid arm-model-row has-profile">'
    + '<div class="field profile-field"><label for="' + prefix + '-profile">Provider or profile</label><select id="' + prefix + '-profile" name="profile">'
    + (() => {
      const choices = profileChoices();
      const initial = settings.provider ? "@" + settings.provider : settings.profile || "";
      if (initial && !choices.some(([id]) => id === initial)) choices.push([initial, initial]);
      return choices.map(([key, text]) => '<option value="' + esc(key) + '"' + (key === initial ? " selected" : "") + ">" + esc(text) + "</option>").join("");
    })()
    + '</select><p class="hint profile-hint" hidden></p></div>'
    + sel("Model", "model", (() => {
      const options = config.models.map(item => [item.id, item.title]);
      const initialModel = settings.model || profileMeta(settings.profile || "")?.model || config.defaults.model;
      if (initialModel && !options.some(([id]) => id === initialModel)) options.unshift([initialModel, initialModel]);
      return options;
    })(), settings.model || profileMeta(settings.profile || "")?.model || config.defaults.model)
    + f("Provider model ID", "provider-model", settings.provider ? settings.model : "")
    + sel("Reasoning effort", "reasoning-effort", config.reasoningEfforts.map(value => [value, words(value)]), settings.reasoning_effort || task.effort)
    + '</div><details class="arm-mekugi advanced" open><summary>Mekugi behavior</summary><div class="toggle-list">'
    + MEKUGI_TOGGLES.map(([name, label]) => cb(label, name, true)).join("")
    + '</div><div class="grid">' + f("Response-start timeout", "timeout", "", "text", "Default: 10m. For example, 30s or 2m.")
    + f("Stream idle timeout", "stream-idle-timeout", "", "text", "Default: 4m.") + '</div></details>'
    + '<details class="arm-skills advanced"><summary>Skills <span class="skill-count"></span></summary><div class="skill-content"></div></details>'
    + '<details class="advanced"><summary>Execution limits</summary><div class="grid">'
    + f("CPU limit", "cpus", settings.cpus || "2", "number") + f("Memory limit", "memory", settings.memory || "4g")
    + f("Time limit (seconds)", "run-timeout", settings.timeout_seconds ?? task.timeout, "number")
    + f("Compaction token limit", "compact", settings.auto_compact_limit ?? ($("f-preset").value === "stock-mekugi" ? task.compactLimit ?? "" : ""), "number")
    + '</div>' + cb("Request parallel work", "parallel-work", settings.parallel_work === true) + '</details>'
    + '<div class="evaluation-baseline" hidden>' + sel("Historical evaluation baseline", "evaluation-baseline", [], "") + '</div></div>';
  for (const input of row.querySelectorAll("input,select")) {
    input.dataset.setting = input.name;
    input.removeAttribute("name");
    input.addEventListener("change", () => {
      if (input.dataset.setting === "profile") syncArmProfile(row, true);
      if (["setup", "revision"].includes(input.dataset.setting)) { row.skillOverrides = {}; row.skillsKey = undefined; }
      if (input.dataset.setting === "launcher" && $("f-preset").value === "setup-commits" && new Set(armElements().map(panel => armValue(panel, "launcher"))).size > 1) $("f-preset").value = "custom";
      updateCombination();
    });
  }
  armInput(row, "cpus").step = "any";
  syncArmProfile(row, false);
  // Runtime timeout and Mekugi response timeout have separate owners.
  for (const flag of settings.mekugi_flags || []) {
    const [name, value] = flag.slice(2).split("="); const input = armInput(row, name);
    if (input?.type === "checkbox") input.checked = value !== "false";
    else if (input) input.value = value;
  }
  row.querySelector(".remove-arm").addEventListener("click", () => {
    const rows = armElements(), removed = rows.indexOf(row);
    for (const panel of rows) {
      const input = armInput(panel, "evaluation-baseline");
      const index = rows.findIndex((_, i) => armKey(i) === input.value);
      if (index >= removed) input.value = index === removed ? "" : armKey(index - 1);
    }
    $(row.dataset.tab).remove(); row.remove();
    if (activeArm === row) activeArm = armElements()[Math.min(removed, armElements().length - 1)];
    updateCombination(); selectArm(activeArm, true);
  });
  const tab = document.createElement("button"); tab.type = "button"; tab.id = row.dataset.tab;
  tab.setAttribute("role", "tab"); tab.setAttribute("aria-controls", row.id);
  tab.addEventListener("click", () => selectArm(row));
  tab.addEventListener("keydown", event => {
    const rows = armElements(), i = rows.indexOf(row);
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : event.key === "ArrowRight" ? (i + 1) % rows.length : event.key === "ArrowLeft" ? (i + rows.length - 1) % rows.length : undefined;
    if (next !== undefined) { event.preventDefault(); selectArm(rows[next], true); }
  });
  $("arm-tabs").append(tab); $("custom-arms").append(row);
  return row;
}
async function loadArmSkills(row) {
  if (!row || row.hidden || armValue(row, "source") === "import") return;
  const setup = armValue(row, "setup"), revision = setup === "stock" ? "stock" : setup === "revision" ? armValue(row, "revision").trim() : undefined;
  const directory = $("f-current-home").value.trim(), key = JSON.stringify([directory, setup, revision]);
  if (row.skillsKey === key) return;
  row.skillsKey = key;
  const content = row.querySelector(".skill-content"), count = row.querySelector(".skill-count");
  count.textContent = ""; content.innerHTML = '<div class="skill-skeleton" aria-label="Fetching setup skills" aria-busy="true"></div>';
  try {
    if (setup === "revision" && !revision) throw new Error("Enter a setup revision to choose skills.");
    const data = setup === "stock" ? { skills: [] } : await api("setup-skills", { directory, revision });
    if (row.skillsKey !== key || !row.isConnected) return;
    count.textContent = data.skills.length ? "(" + data.skills.length + ")" : "";
    content.innerHTML = data.skills.length ? '<div class="button-row skill-actions"><button type="button" class="disable-skills">Disable all</button><button type="button" class="reset-skills">Use setup defaults</button></div><div class="skill-list"></div>' : '<p class="hint">' + (setup === "stock" ? "Minimal guidance includes no setup skills." : "No skills are configured in this setup.") + '</p>';
    for (const skill of data.skills) {
      const label = document.createElement("label"); label.className = "check skill-toggle";
      const input = document.createElement("input"); input.type = "checkbox"; input.checked = row.skillOverrides[skill.name] ?? skill.enabled;
      input.addEventListener("change", () => { row.skillOverrides[skill.name] = input.checked; $("input-status").hidden = true; saveArmsDraft(); });
      const text = document.createElement("span"); text.textContent = skill.name;
      if (skill.conditional) { const note = document.createElement("small"); note.textContent = "Conditional in setup"; text.append(note); }
      label.append(input, text); content.querySelector(".skill-list").append(label);
    }
    content.querySelector(".disable-skills")?.addEventListener("click", () => {
      for (const input of content.querySelectorAll(".skill-list input")) {
        input.checked = false;
        input.dispatchEvent(new Event("change"));
      }
    });
    content.querySelector(".reset-skills")?.addEventListener("click", () => { row.skillOverrides = {}; row.skillsKey = undefined; loadArmSkills(row); saveArmsDraft(); });
  } catch (error) {
    if (row.skillsKey !== key || !row.isConnected) return;
    content.replaceChildren(); const message = document.createElement("p"); message.className = "error"; message.setAttribute("role", "alert"); message.textContent = error.message;
    const retry = document.createElement("button"); retry.type = "button"; retry.textContent = "Retry skills";
    retry.addEventListener("click", () => { row.skillsKey = undefined; loadArmSkills(row); saveArmsDraft(); }); content.append(message, retry);
  }
}
function applyPreset() {
  const preset = $("f-preset").value;
  const definitions = {
    custom: [["codex", "stock"], ["mekugi", "HEAD"]],
    "setup-commits": [["codex", "HEAD"], ["codex", "HEAD"]],
    "stock-current": [["codex", "stock"], ["codex", "current"]],
    "same-setup": [["codex", "current"], ["mekugi", "current"]],
    "stock-mekugi": [["codex", "stock"], ["mekugi", "stock"]],
    "duplicate-output": [["mekugi", "current"], ["mekugi", "current"]],
  };
  $("custom-arms").replaceChildren(); $("arm-tabs").replaceChildren();
  for (const [launcher, revision] of definitions[preset]) addCustomArm(launcher, revision);
  activeArm = armElements()[0]; updateCombination(); selectArm(activeArm);
}
function drawLaunch() {
  customArmIndex = 0; $("input-status").hidden = true;
  $("prepare-only").checked = false; $("paid-consent").checked = false;
  const task = config.tasks.find(item => item.id === config.defaults.task);
  $("launch-fields").innerHTML = '<section class="task-settings"><h2>Task</h2><div class="grid">'
    + select("Pinned task", "task", config.tasks.map(item => [item.id, item.title]), config.defaults.task)
    + field("Source checkout", "source", task.source, "text", sourceHint(task)) + '</div>'
    + '<details class="advanced" id="custom-task-fields" hidden><summary>Custom task contract</summary><div class="grid">'
    + field("Portable task-pack manifest", "task-pack") + field("Task prompt file", "task-file") + field("Criteria JSON file", "criteria")
    + field("Base commit", "base") + field("Forbidden solution commit", "forbidden")
    + select("Task profile", "profile", [["", "Default"], ["task", "Portable task"], ["mekugi", "Mekugi"], ["skills-mgr-bundle", "Skills manager bundle"], ["godoxy-icons", "GoDoxy icons"]])
    + '</div></details></section><section class="arm-workspace"><div class="section-heading"><h2>Arms</h2>'
    + select("Comparison preset", "preset", config.comparisons.map(item => [item.id, item.title]), config.defaults.preset) + '</div>'
    + '<div class="arm-tab-bar"><div id="arm-tabs" role="tablist" aria-label="Comparison arms"></div><button id="add-custom-arm" type="button">Add arm</button></div><div id="custom-arms"></div></section>'
    + '<div id="evaluation-settings">' + select("Evaluation", "evaluation-mode", [["fresh", "Full evaluation (grade and judge)"], ["reuse", "Reuse historical evaluation"], ["none", "Model only (skip grading and judging)"]], "fresh") + '</div>'
    + '<details class="advanced"><summary>Repeat trials</summary><div class="grid">' + field("Fresh trial count", "count", "1", "number")
    + select("Trial arm order", "order", [["concurrent", "Concurrent"], ["alternating", "Alternating first arm"]], "concurrent") + '</div></details>'
    + '<details class="advanced"><summary>Host infrastructure</summary><div class="grid">' + sharedFields() + '</div></details>'
    + '<details class="advanced"><summary>Start from a completed run</summary>' + field("Previous run directory", "reuse-directory")
    + '<button id="reuse-run" type="button">Compare against HEAD</button><p id="reuse-status" role="status" hidden></p></details>';
  $("f-reuse-directory").removeAttribute("name");
  $("reuse-run").addEventListener("click", event => compareAgainstHead($("f-reuse-directory").value, "reuse-status", event.currentTarget));
  $("f-preset").addEventListener("change", applyPreset);
  $("add-custom-arm").addEventListener("click", () => { const row = addCustomArm(); updateCombination(); selectArm(row, true); });
  $("f-task").addEventListener("change", () => {
    const task = config.tasks.find(item => item.id === $("f-task").value);
    $("f-source").value = task.source; $("f-source").closest(".field").querySelector(".hint").textContent = sourceHint(task);
    if (task.preset) { $("f-preset").value = task.preset; applyPreset(); }
    for (const row of armElements()) { armInput(row, "run-timeout").value = task.timeout; armInput(row, "reasoning-effort").value = task.effort; }
    updateCombination();
  });
  for (const id of ["f-mekugi-build", "f-task-pack", "f-evaluation-mode"]) $(id).addEventListener("change", updateCombination);
  $("f-current-home").addEventListener("change", () => { for (const row of armElements()) { row.skillOverrides = {}; row.skillsKey = undefined; } updateCombination(); });
  $("f-auth-file").addEventListener("change", async () => {
    try {
      const response = await api("profiles", { authFile: $("f-auth-file").value });
      if (Array.isArray(response.profiles)) { config.profiles = response.profiles; refreshProfilePickers(); }
    } catch { /* Keep the currently loaded profiles if the path is incomplete. */ }
  });
  $("launch-form").oninput = () => { $("input-status").hidden = true; saveArmsDraft(); };
  $("launch-form").onchange = saveArmsDraft;
  armsDraftReady = false;
  if (!restoreArmsDraft()) applyPreset();
  armsDraftReady = true;
  updateConsent();
}
function setEnabled(id, enabled) { if ($(id)) $(id).disabled = !enabled; }
function updateCombination() {
  const preset = $("f-preset").value, rows = armElements(), imports = importedArmRows(), reuse = imports.length && $("f-evaluation-mode").value === "reuse";
  $("add-custom-arm").hidden = preset !== "custom";
  for (const [index, row] of rows.entries()) {
    const imported = armValue(row, "source") === "import", launcher = armValue(row, "launcher");
    const label = preset === "duplicate-output" && !imported ? "Mekugi · Output " + (index ? "on" : "off") : imported ? "Previous · " + armValue(row, "import-arm") : (launcher === "mekugi" ? "Mekugi" : "Codex") + " · " + (armValue(row, "setup") === "stock" ? "Minimal" : armValue(row, "setup") === "current" ? "Current" : armValue(row, "revision"));
    $(row.dataset.tab).textContent = label;
    row.querySelector(".arm-heading").hidden = preset !== "custom" || rows.length <= 2;
    row.querySelector(".fresh-fields").hidden = imported; row.querySelector(".fresh-identity").hidden = imported; row.querySelector(".import-fields").hidden = !imported;
    armInput(row, "setup").disabled = preset !== "custom";
    armInput(row, "revision").closest(".field").hidden = armValue(row, "setup") !== "revision";
    armInput(row, "launcher").disabled = !(preset === "custom" || preset === "stock-current" && index === 1 || preset === "setup-commits");
    row.querySelector(".fresh-identity").hidden = imported || armInput(row, "launcher").disabled;
    armInput(row, "setup").closest(".field").hidden = preset !== "custom";
    const guidance = armInput(row, "setup").closest(".grid");
    guidance.hidden = preset !== "custom" && armValue(row, "setup") !== "revision";
    guidance.classList.toggle("single-field", preset !== "custom" || armValue(row, "setup") !== "revision");
    if (row.querySelector(".profile-field")) syncArmProfile(row, false);
    row.querySelector(".arm-mekugi").hidden = launcher !== "mekugi" || armValue(row, "profile").startsWith("@");
    const dedup = armInput(row, "deduplicate-output"); dedup.disabled = preset === "duplicate-output";
    if (dedup.disabled) dedup.checked = index === 1;
    row.querySelector(".evaluation-baseline").hidden = !reuse || imported;
    const baseline = armInput(row, "evaluation-baseline"), previous = baseline.value;
    baseline.innerHTML = imports.map(item => '<option value="' + item.target_arm + '">' + esc($(rows.find((_, i) => armKey(i) === item.target_arm).dataset.tab).textContent) + '</option>').join("");
    baseline.value = imports.some(item => item.target_arm === previous) ? previous : imports.at(-1)?.target_arm || "";
  }
  const mekugi = rows.some(row => armValue(row, "launcher") === "mekugi");
  for (const id of ["f-mekugi-source", "f-mekugi-bin"]) setEnabled(id, mekugi && !$("f-mekugi-build").value.trim());
  setEnabled("f-mekugi-build", mekugi);
  for (const id of ["f-mekugi-source", "f-mekugi-bin", "f-mekugi-build"]) $(id).closest(".field").hidden = !mekugi;
  const evalSelect = $("f-evaluation-mode");
  const reuseOption = evalSelect.querySelector('option[value="reuse"]');
  if (reuseOption) { reuseOption.disabled = !imports.length; reuseOption.hidden = !imports.length; }
  if (!imports.length && evalSelect.value === "reuse") evalSelect.value = "fresh";
  const custom = $("f-task").value === "custom";
  $("custom-task-fields").hidden = !custom;
  for (const input of $("custom-task-fields").querySelectorAll("input,select")) input.disabled = !custom;
  if (custom && $("f-task-pack").value.trim()) for (const name of ["base", "forbidden", "task-file", "criteria", "profile"]) setEnabled("f-" + name, false);
  $("input-status").hidden = true;
  if (activeArm?.isConnected) selectArm(activeArm);
  saveArmsDraft();
}
function updateConsent() {
  const paid = !$("prepare-only").checked;
  $("consent-label").hidden = !paid;
  $("start-operation").disabled = busy || Boolean(activeId) || paid && !$("paid-consent").checked;
  $("start-operation").textContent = paid ? "Prepare and start run" : "Prepare comparison";
  $("inference-note").textContent = paid ? "Uses your local authentication and quota. Costs are list-price estimates." : "Prepares isolated arms without model requests. Missing source checkouts and runtime images may be built.";
}
function launchRequest() {
  const options = formOptions($("launch-form")), rows = armElements();
  if (options.preset === "custom") options.arms = JSON.stringify(customArmRows());
  if (options.preset === "setup-commits") {
    options["setup-a-commit"] = armValue(rows[0], "revision"); options["setup-b-commit"] = armValue(rows[1], "revision");
    // Different launchers make this an explicit composition rather than a shared-launcher preset.
    if (armValue(rows[0], "launcher") !== armValue(rows[1], "launcher")) {
      options.preset = "custom"; options.arms = JSON.stringify(customArmRows()); delete options["setup-a-commit"]; delete options["setup-b-commit"];
    } else options["current-launcher"] = armValue(rows[1], "launcher");
  }
  if (options.preset === "stock-current") options["current-launcher"] = armValue(rows[1], "launcher");
  options["arm-settings"] = JSON.stringify(Object.fromEntries(rows.map((row, i) => [armKey(i), armSettings(row)])));
  const imports = importedArmRows();
  if (imports.length) options["import-arms"] = JSON.stringify(imports);
  if (imports.length && options["evaluation-mode"] === "reuse") options["evaluation-baselines"] = JSON.stringify(Object.fromEntries(rows.flatMap((row, i) => imports.some(item => item.target_arm === armKey(i)) ? [] : [[armKey(i), armValue(row, "evaluation-baseline")]])));
  if ($("prepare-only").checked) options["prepare-only"] = true;
  else if ($("paid-consent").checked) options["confirm-paid-inference"] = true;
  return { command: "launch", options };
}
async function compareAgainstHead(directory, statusId, button) {
  button.disabled = true; showNotice(statusId, "Reading retained comparison…");
  try {
    const draft = await api("comparison-draft", { directory }), options = draft.options;
    drawLaunch();
    for (const [name, value] of Object.entries(options)) if ($("f-" + name)) $("f-" + name).value = value;
    $("custom-arms").replaceChildren(); $("arm-tabs").replaceChildren();
    const settings = JSON.parse(options["arm-settings"] || "{}");
    for (const [i, arm] of JSON.parse(options.arms).entries()) addCustomArm(arm.launcher, arm.setup_commit, {
      ...(options["codex-profile"] ? { profile: options["codex-profile"] } : {}),
      model: options.model, reasoning_effort: options["reasoning-effort"], cpus: options.cpus, memory: options.memory,
      timeout_seconds: Number(options.timeout), mekugi_flags: JSON.parse(options["mekugi-flags"] || "[]"), ...settings[armKey(i)],
    });
    const rows = armElements();
    for (const imported of JSON.parse(options["import-arms"])) {
      const row = rows.find((_, i) => armKey(i) === imported.target_arm);
      armInput(row, "source").value = "import"; armInput(row, "import-directory").value = imported.run_dir; armInput(row, "import-arm").value = imported.arm;
      row.querySelector(".imported-setup").textContent = draft.labels[imported.arm];
    }
    activeArm = rows.at(-1); updateCombination(); selectArm(activeArm, true);
    selected = undefined; $("launch-view").hidden = false; $("watch-view").hidden = true;
    history.replaceState(null, "", "/"); connectEvents();
    showNotice("input-status", "Previous results imported. Review the fresh HEAD arm and authorize inference to start.");
  } catch (error) { showNotice(statusId, error.message, true); }
  finally { button.disabled = false; }
}
async function perform(id, endpoint, body) {
  if (busy || !body) return;
  busy = true; updateConsent();
  showNotice(id, endpoint === "check" ? "Checking local inputs…" : "Starting local operation…");
  try {
    const result = await api(endpoint, body);
    if (endpoint === "check") showNotice(id, "Inputs checked. " + (result.warnings.join(" ") || "The CLI checks evidence identity before execution."));
    else {
      $("paid-consent").checked = false;
      if ($("a-confirm-paid-inference")) $("a-confirm-paid-inference").checked = false;
      activeId = result.id;
      showNotice(id, "Operation started");
      await selectEntry(result.id);
    }
  } catch (error) { showNotice(id, error.message, true); }
  finally { busy = false; updateConsent(); }
}
// Transfer deferred evidence to its disclosure so closed branches stay out of the DOM.
const pendingTrees = new Map();
let treeIndex = 0;
function treeBranch(value, depth, names, passes) {
  const id = String(++treeIndex);
  pendingTrees.set(id, () => tree(value, depth, names, passes));
  return ' data-tree="' + id + '"';
}
function bindTrees(root, opened = []) {
  for (const detail of root.querySelectorAll("details[data-tree]")) {
    const render = pendingTrees.get(detail.dataset.tree);
    pendingTrees.delete(detail.dataset.tree);
    detail.removeAttribute("data-tree");
    const expand = () => {
      if (!detail.open) return;
      detail.removeEventListener("toggle", expand);
      detail.insertAdjacentHTML("beforeend", render());
      bindTrees(detail, opened);
    };
    detail.addEventListener("toggle", expand);
    if (opened.includes(detail.querySelector("summary").textContent)) detail.open = true;
    expand();
  }
}
function tree(value, depth = 0, names = {}, passes = []) {
  names = assessmentNames(value, { ...names, ...obj(obj(value).arm_labels) });
  const judge = obj(obj(value).judge), recordedPasses = obj(judge.result).passes ?? judge.passes;
  if (Array.isArray(recordedPasses)) passes = recordedPasses;
  if (value === null || value === undefined) return '<span class="hint">Unknown</span>';
  if (typeof value !== "object") return esc(typeof value === "boolean" ? value ? "Yes" : "No" : displayName(value, names));
  if (depth > 9) return "<pre>" + esc(displayName(JSON.stringify(value, null, 2), names)) + "</pre>";
  const entries = Object.entries(value);
  const label = (key) => displayName(key.startsWith("current_minus_stock") && names.current && names.stock
    ? `${names.current} minus ${names.stock}${words(key.slice("current_minus_stock".length))}` : Object.hasOwn(names, key) ? names[key] : words(key), names);
  const scalar = entries.filter(([, item]) => item === null || typeof item !== "object");
  const nested = entries.filter(([, item]) => item !== null && typeof item === "object");
  return (scalar.length ? "<dl>" + scalar.map(([key, item]) => "<dt>" + esc(label(key)) + "</dt><dd>" + tree(item, depth + 1, names, passes) + "</dd>").join("") + "</dl>" : "")
    + nested.map(([key, item]) => "<details" + treeBranch(item, depth + 1, semanticNames(key, passes, names), passes) + "><summary>" + esc(label(key)) + (Array.isArray(item) ? " (" + item.length + ")" : "") + "</summary></details>").join("");
}
function disclosure(title, value, names, passes) {
  return '<details class="tree"' + treeBranch(value, 0, names, passes) + '><summary>' + esc(title) + "</summary></details>";
}
function metricTable(report, state, labels) {
  const arms = obj(report.arms);
  const results = obj(state.results);
  const values = (arm) => ({ result: obj(obj(arms[arm]).result ?? results[arm]), totals: obj(obj(arms[arm]).usage).complete === false ? {} : obj(obj(obj(arms[arm]).usage).totals) });
  const keys = Object.keys(labels);
  const evaluationSkipped = obj(report.evaluation ?? state.evaluation).mode === "none";
  const rows = [
    ...(evaluationSkipped ? [] : [["Behavioral grade", arm => gradeChip(obj(report.evidence_dimensions)[arm]), "", true]]),
    ["Agent time", arm => duration(values(arm).result.agent_elapsed_ms) + (values(arm).result.recovery ? " (recovered Docker container duration)" : ""), "agent_elapsed_ms"],
    ["Estimated API cost", arm => typeof values(arm).totals.estimated_api_usd === "number" ? "$" + metric(values(arm).totals.estimated_api_usd, 6) : "Unknown", "estimated_api_usd"],
    ["Input tokens", arm => metric(values(arm).totals.input_tokens), "input_tokens"],
    ["Cached input tokens", arm => {
      const { input_tokens: input, cached_input_tokens: cached } = values(arm).totals;
      const rate = Number.isFinite(input) && input > 0 && Number.isFinite(cached)
        ? ` (${metric(cached / input * 100, 2)}% of input)` : "";
      return metric(cached) + rate;
    }, "cached_input_tokens"],
    ["Output tokens", arm => metric(values(arm).totals.output_tokens), "output_tokens"],
    ["Command time", arm => typeof values(arm).totals.command_seconds === "number" ? metric(values(arm).totals.command_seconds, 2) + " s" : "Unknown", "command_seconds"],
  ];
  const change = (arm, key) => {
    if (key === "agent_elapsed_ms" && (values(arm).result.recovery?.timing_source || "native-controller") !== (values(keys[0]).result.recovery?.timing_source || "native-controller")) return "Not available";
    const changes = obj(obj(report.baseline_differences_percent)[arm] ?? (arm === "current" ? report.current_minus_stock_percent : null));
    return typeof changes[key] === "number" && Number.isFinite(changes[key]) ? (changes[key] > 0 ? "+" : "") + metric(changes[key], 2) + "%" : "Not available";
  };
  return '<div class="table-scroll" tabindex="0" role="region" aria-label="Pair measurements"><table><thead><tr><th>Measurement</th>' + keys.map((arm, index) => '<th class="' + (index === 0 ? "a" : "b") + '">' + esc(labels[arm]) + "</th>").join("") + "</tr></thead><tbody>"
    + rows.map(([label, value, key, html]) => "<tr><th>" + esc(label) + "</th>" + keys.map((arm, index) => '<td class="metric ' + (index === 0 ? 'a' : 'b') + '">' + (html ? value(arm) : esc(value(arm))) + (key && index ? '<span class="metric-change">' + esc(change(arm, key)) + "</span>" : "") + "</td>").join("") + "</tr>").join("") + '</tbody></table></div><p class="hint">' + (keys.length === 2 ? 'Change compares ' + esc(labels[keys[1]]) + ' with ' : 'Changes compare each setup with ') + esc(labels[keys[0]]) + ". Positive percentages mean more time, cost, or tokens, not better quality.</p>";
}
function recoveryNotice(report, state, labels) {
  const recovered = Object.keys(labels).flatMap(arm => {
    const result = obj(obj(obj(report.arms)[arm]).result ?? obj(state.results)[arm]);
    return result.recovery ? [[arm, result.recovery]] : [];
  });
  if (!recovered.length) return "";
  return '<div class="notice"><strong>Recovered evidence</strong><ul>' + recovered.map(([arm, item]) => '<li><strong>' + esc(labels[arm])
    + '</strong>: recovered from run ' + esc(item.source_run_id) + ', arm ' + esc(item.source_arm) + '; collected ' + esc(item.collected_at)
    + '. Timing: Docker container duration (docker-inspect). Native controller elapsed time unavailable.<ul>'
    + (item.caveats || []).map(caveat => '<li>' + esc(caveat) + '</li>').join('') + '</ul></li>').join('')
    + '</ul><p>Cross-source duration rankings and percentages are unavailable.</p></div>';
}
function statusChip(status, text = words(status)) {
  return '<span class="status-chip ' + esc(status) + '">' + esc(text) + "</span>";
}
function gradeChip(evidence) {
  const verified = obj(evidence);
  const behavior = verified.evaluation_validity === "valid" ? verified.behavior : "unassessed";
  return behavior === "pass" ? statusChip("pass", "Passed") : behavior === "fail" ? statusChip("fail", "Failed") : statusChip("unassessed", "Not graded");
}
function armGrade(report, state, arm) {
  return obj(obj(obj(obj(report.arms)[arm]).result).grade ?? obj(obj(state.results)[arm]).grade);
}
function passKeys(semantic) {
  return Object.keys(obj(semantic)).filter((key) => /^pass-\d+$/.test(key)).sort();
}
function criteriaCount(items) {
  const counts = {};
  for (const item of items) counts[obj(item).status] = (counts[obj(item).status] || 0) + 1;
  if (items.length && counts.pass === items.length) return items.length + "/" + items.length + " criteria pass";
  return ["pass", "fail", "unassessed"].filter((status) => counts[status]).map((status) => counts[status] + " " + status).join(" · ") || "No criteria recorded";
}
// Judge passes keyed by arm. Candidate IDs are positional per pass, so map them through each pass's presentation order.
function judgedPasses(report) {
  const passes = obj(obj(report.judge).result).passes;
  return (Array.isArray(passes) ? passes : []).map((pass) => {
    const order = Array.isArray(pass.presentation) ? pass.presentation : [];
    const arm = (id) => order[Number(String(id).replace("candidate-", "")) - 1] || id;
    const scores = {};
    for (const [id, value] of Object.entries(obj(pass.scores))) scores[arm(id)] = obj(value);
    return { pass: pass.pass, winner: arm(pass.winner), scores };
  });
}
function scoreRubricId(score, scoring) {
  return score.rubric || obj(scoring).legacy_rubric || "legacy";
}
function scoreRubricLabel(score, scoring) {
  return obj(obj(obj(scoring).rubrics)[scoreRubricId(score, scoring)]).label || (score.rubric ? words(score.rubric) : "Legacy recorded rubric");
}
function scoreAxisLabel(key, scoring) {
  return obj(obj(scoring).labels)[key] || words(key).replace(/^./, char => char.toUpperCase());
}
function verdictSummary(report, state, labels, complete) {
  if (obj(report.evaluation ?? state.evaluation).mode === "none") {
    return '<div class="result-summary' + (complete ? "" : " warn") + '"><strong>Model-only run (no grading or judging)</strong><p>'
      + esc(report.winner_reason || "Grading and judging were skipped. Token, cost, and wall-time measurements are shown below.")
      + '</p><p class="hint">' + (complete ? "Measurement complete." : "Measurement incomplete.") + "</p></div>";
  }
  const name = (arm) => arm === "tie" ? "tie" : arm === "none" || !arm ? "neither" : labels[arm] || "Unmapped setup";
  const winner = report.winner;
  const headline = Object.hasOwn(labels, winner) ? "Overall winner: " + labels[winner] : winner === "tie" ? "Overall result: tie" : "No overall winner";
  const passes = judgedPasses(report);
  const agreement = obj(obj(report.judge).result).agreement;
  const judged = passes.length ? " Judge: " + passes.map((pass) => "pass " + pass.pass + " chose " + name(pass.winner)).join(", ") + (typeof agreement === "boolean" ? agreement ? "; passes agree." : "; passes disagree." : ".") : "";
  const settled = complete && [...Object.keys(labels), "tie"].includes(winner);
  const card = (arm, side) => {
    const semantic = armGrade(report, state, arm).semantic;
    const lines = passKeys(semantic).map((key) => {
      const number = Number(key.slice(5));
      const score = obj(passes.find((pass) => pass.pass === number)?.scores[arm]);
      const total = score.weighted_total;
      const existing = obj((obj(semantic)[key + "-existing"] || [])[0]).status;
      const retained = obj((obj(semantic)[key + "-retained"] || [])[0]).status;
      return "<li><strong>Pass " + number + "</strong> " + esc(criteriaCount(Array.isArray(semantic[key]) ? semantic[key] : []))
        + (typeof total === "number" ? " · score " + esc(metric(total, 1)) + "/100 (" + esc(scoreRubricLabel(score, report.scoring)) + ")" : "")
        + (existing && existing !== "pass" ? " · existing tests " + esc(words(existing)) : "")
        + (retained && retained !== "pass" ? " · retained baseline tests " + esc(words(retained)) : "") + "</li>";
    });
    return '<article class="verdict-card ' + side + '"><h4>' + esc(labels[arm]) + "</h4>" + gradeChip(obj(report.evidence_dimensions)[arm])
      + (lines.length ? "<ul>" + lines.join("") + "</ul>" : '<p class="hint">No criterion results recorded.</p>') + "</article>";
  };
  return '<div class="result-summary' + (settled ? "" : " warn") + '"><strong>' + esc(headline) + "</strong><p>" + esc(report.winner_reason || report.comparison_exclusion || "Interpret the available evidence with its validity gates.") + "</p>"
    + '<p class="hint">' + (complete ? "Measurement complete." : "Measurement incomplete.") + esc(judged) + "</p></div>"
    + '<div class="verdict-grid">' + Object.keys(labels).map((arm, index) => card(arm, index === 0 ? "a" : "b")).join("") + "</div>";
}
function scoreTable(report, labels) {
  const passes = judgedPasses(report);
  if (!passes.length) return "";
  const keys = Object.keys(labels);
  const scoring = obj(report.scoring);
  const scores = passes.flatMap(pass => Object.values(pass.scores));
  const rubrics = [...new Set(scores.map(score => scoreRubricId(score, scoring)))];
  const axes = Object.keys(obj(scoring.labels));
  if (!axes.length) axes.push(...new Set([...scores.flatMap(score => Object.keys(score).filter(key => key !== "weighted_total" && key !== "rubric")), ...QUALITY_ASPECT_KEYS]));
  const weights = rubrics.length === 1 ? obj(obj(obj(scoring.rubrics)[rubrics[0]]).weights) : {};
  const rows = axes.map(key => [key, scoreAxisLabel(key, scoring) + (typeof weights[key] === "number" ? " (" + weights[key] + "%)" : "")]);
  rows.push(["weighted_total", "Recorded weighted total (of 100)"]);
  const cell = (pass, arm, key, side) => {
    const value = obj(pass.scores[arm])[key];
    const lead = rubrics.length === 1 && typeof value === "number" && keys.every(other => other === arm || typeof obj(pass.scores[other])[key] === "number" && value > obj(pass.scores[other])[key]);
    const text = value === null || value === undefined && QUALITY_ASPECT_KEYS.includes(key) ? "Unassessed" : metric(value, 2);
    return '<td class="metric ' + side + (lead ? " lead" : "") + '">' + esc(text) + "</td>";
  };
  return '<h3>Judge scores</h3><div class="table-scroll" tabindex="0" role="region" aria-label="Judge scores"><table><thead><tr><th rowspan="2">Score</th>' + keys.map(arm => '<th colspan="' + passes.length + '">' + esc(labels[arm]) + "</th>").join("") + "</tr><tr>"
    + keys.map(() => passes.map(pass => "<th>Pass " + esc(pass.pass) + "</th>").join("")).join("") + "</tr></thead><tbody>"
    + '<tr><th>Scoring rubric</th>' + keys.map(arm => passes.map(pass => '<td>' + esc(scoreRubricLabel(obj(pass.scores[arm]), scoring)) + '</td>').join("")).join("") + '</tr>'
    + rows.map(([key, label]) => "<tr><th>" + esc(label) + "</th>" + keys.map((arm, index) => passes.map((pass, passIndex) => cell(pass, arm, key, passIndex === 0 ? index === 0 ? "a" : "b" : "")).join("")).join("") + "</tr>").join("")
    + '</tbody></table></div><p class="hint">Component scores range from 0 to 5; recorded weighted totals range from 0 to 100. Missing aspect scores and incomplete totals remain unassessed. Bold compares scores only within one rubric.</p>'
    + rubrics.map(id => {
      const rubric = obj(obj(scoring.rubrics)[id]);
      return Object.keys(obj(rubric.weights)).length ? '<p class="hint">' + esc(rubric.label) + ': ' + Object.entries(rubric.weights).map(([key, weight]) => esc(scoreAxisLabel(key, scoring)) + ' ' + esc(weight) + '%').join(', ') + '.</p>' : '';
    }).join("")
    + (report.score_comparison_issue ? '<p class="notice">' + esc(report.score_comparison_issue) + '</p>' : '');
}
function criterionTable(report, labels) {
  const contract = obj(obj(report.criteria).contract);
  const criteria = Array.isArray(contract.criteria) ? contract.criteria : [];
  if (!criteria.length) return "";
  const passes = obj(obj(report.judge).result).passes;
  const findings = (arm, id) => {
    const semantic = obj(obj(obj(obj(report.arms)[arm]).result).grade).semantic;
    return passKeys(semantic).flatMap((key) => (Array.isArray(semantic[key]) ? semantic[key] : []).filter((item) => obj(item).criterion === id)
      .map((item) => ({ key, item, names: semanticNames(key, passes, labels) })));
  };
  const cell = (arm, id, list) => list.length
    ? '<div class="chips">' + list.map(({ key, item }) => statusChip(item.status, "P" + key.slice(5) + " · " + words(item.status))).join("") + '</div><details class="criterion-reasoning" data-key="' + esc(arm + ":" + id) + '"><summary>Reasoning</summary>'
      + list.map(({ key, item, names }) => '<div class="criterion-finding"><p class="hint">' + esc(words(key)) + " · " + esc(item.basis) + "</p><p>" + esc(displayName(item.reasoning, names)) + "</p></div>").join("") + "</details>"
    : '<span class="hint">Not assessed</span>';
  const keys = Object.keys(labels);
  return '<h3>Criterion outcomes</h3><p class="hint">Highlighted rows differ between setups. Expand Reasoning for each pass evidence.</p><div class="table-scroll" tabindex="0" role="region" aria-label="Criterion outcomes"><table class="criteria"><thead><tr><th>Criterion</th>' + keys.map((arm, index) => '<th class="' + (index === 0 ? "a" : "b") + '">' + esc(labels[arm]) + "</th>").join("") + '</tr></thead><tbody>'
    + criteria.map(item => {
      const lists = keys.map(arm => findings(arm, item.id));
      const differs = new Set(lists.map(list => JSON.stringify(list.map(({ item: found }) => found.status)))).size > 1;
      return "<tr" + (differs ? ' class="differs"' : "") + "><th>" + esc(item.id) + '<p class="hint">' + esc(item.description) + '</p></th>' + keys.map((arm, index) => "<td>" + cell(arm, item.id, lists[index]) + "</td>").join("") + "</tr>";
    }).join("") + "</tbody></table></div>";
}
function resourceSummary(report) {
  const comparisons = Array.isArray(report.resource_explanation) ? report.resource_explanation : [];
  const findings = Array.isArray(obj(report.workflow_mechanisms).findings) ? report.workflow_mechanisms.findings : [];
  return '<h3>Why token and request usage differs</h3>'
    + (comparisons.length ? comparisons.map((item) => '<section class="assessment-pass"><p>' + esc(item.summary) + '</p><ul>' + (Array.isArray(item.drivers) ? item.drivers : []).map((driver) => '<li>' + esc(driver) + '</li>').join('') + '</ul></section>').join('')
      : '<p class="hint">Regenerate the report to explain resource differences from retained usage. Single-arm runs have no comparison.</p>')
    + (findings.length ? '<h4>Observed workflow contributors</h4><ul>' + [...new Set(findings.map((item) => item.mechanism))].map((title) => '<li>' + esc(title) + '</li>').join('') + '</ul>'
      + '<details class="assessment-details" data-key="workflow-causes"><summary>Workflow evidence and limits</summary>' + findings.map((item) => '<p><strong>' + esc(item.mechanism) + '</strong></p><p>' + esc(item.explanation) + '</p><ul>' + (item.evidence || []).map((evidence) => '<li>' + esc(evidence) + '</li>').join('') + '</ul><p class="hint">' + esc(item.limitation) + '</p>').join('') + '</details>'
      : '<p class="hint">The recorded workflow does not establish why extra requests occurred. Request counts alone cannot identify the responsible instruction, retries, or cache-miss cause.</p>')
    + '<p class="hint">Accounting locates the difference; observed workflow contributors do not establish a general causal effect from one run.</p>';
}
function reliabilityTable(report, labels) {
  const cohorts = obj(report.reliability).cohorts;
  if (!Array.isArray(cohorts)) return '<p class="hint">Scored-attempt reliability is unavailable for this report.</p>';
  const rows = cohorts.map(({arm,source,schedule,summary:s}) => '<tr><th>'+esc(labels[arm] || arm)+'</th><td>'+esc(source+' / '+schedule)+'</td><td>'+metric(s.attempted)+'</td><td>'+metric(s.scored)+'</td><td>'+metric(s.passing)+'</td><td>'+metric(s.excluded)+'</td><td>'+metric(s.cost_covered)+' / '+metric(s.scored)+'</td><td>'+(s.pass_rate == null ? 'Unavailable' : metric(s.pass_rate*100,1)+'%')+'</td><td>'+(s.cost_per_verified_success_usd == null ? esc(s.cost_per_verified_success_status) : '$'+metric(s.cost_per_verified_success_usd,6))+'</td></tr>').join('');
  return '<h3>Scored-attempt reliability</h3><p class="hint">Task/model failures and candidate budget timeouts are scored. Infrastructure failures, evaluator failures, unassessed outcomes, and administrative cancellations are excluded and counted separately. Costs include scored failures; evaluator spend is separate.</p><div class="table-scroll"><table><thead><tr><th>Setup</th><th>Source / schedule</th><th>Attempted</th><th>Scored</th><th>Passing</th><th>Excluded</th><th>Cost covered</th><th>Pass rate</th><th>USD / verified success</th></tr></thead><tbody>'+rows+'</tbody></table></div>'
    +disclosure('Outcome categories, timeout rates and coverage',report.reliability,labels);
}

function evidenceDimensions(report, labels) {
  const entries = Object.entries(obj(report.evidence_dimensions));
  if (!entries.length) return '';
  const quality = obj(report.quality_selection);
  return '<h3>Evidence validity</h3><div class="table-scroll"><table><thead><tr><th>Setup</th><th>Capture</th><th>Execution</th><th>Behavior</th><th>Evaluation</th><th>Usage observation</th><th>Request coverage</th><th>Pricing precision</th><th>Cost ranking</th></tr></thead><tbody>'
    +entries.map(([arm,d])=>'<tr><th>'+esc(labels[arm] || arm)+'</th>'+[obj(d.capture).status,d.execution,d.behavior,d.evaluation_validity,d.usage_observation,d.request_coverage,d.pricing_precision,d.cost_ranking_eligible?'eligible':'unavailable'].map(value=>'<td>'+esc(value || 'unknown')+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>'
    +'<h3>Quality selection</h3><p class="hint">Policy: '+esc(quality.policy || 'unknown')+'. '+esc(quality.interpretation || '')+'</p>'
    +'<div class="table-scroll"><table><thead><tr><th>Pass</th><th>Weighted-score leaders</th><th>Holistic preference</th><th>Disagreement</th></tr></thead><tbody>'
    +(quality.passes || []).map(p=>'<tr><th>'+esc(p.pass)+'</th><td>'+esc((p.weighted_score_leaders || []).map(arm=>labels[arm] || arm).join(', ') || 'Unavailable')+'</td><td>'+esc(p.holistic_judge_preference === null?'Not applicable':labels[p.holistic_judge_preference] || p.holistic_judge_preference)+'</td><td>'+esc(p.preference_comparison_available ? p.disagreement ? 'Yes' : 'No' : 'Unavailable')+'</td></tr>').join('')+'</tbody></table></div>';
}

function fixedVerifierResults(report, labels) {
  const attempts = Object.entries(obj(report.fixed_verifier_results)).flatMap(([arm, items]) =>
    (Array.isArray(items) ? items : []).map((item, index) => ({arm, index, result: obj(item.result)})));
  if (!attempts.length) return '';
  return '<h3>Original fixed verifier</h3><p class="hint">'+(report.evaluator_mode === 'fixed-verifier'
    ? 'This run uses the pinned original reward gate.' : 'These supplemental outcomes leave the adaptive quality assessment unchanged.')
    +' Original-verifier rewards retain their upstream trust boundary. Official benchmark comparability has not been established.</p>'
    +'<div class="table-scroll"><table><thead><tr><th>Setup / verifier attempt</th><th>Dataset / task</th><th>Execution</th><th>Behavior</th><th>Evaluation</th><th>Reward</th></tr></thead><tbody>'
    +attempts.map(({arm,index,result:r})=>'<tr><th>'+esc((labels[arm] || arm)+' / '+(index+1))+'</th><td>'
      +esc(obj(obj(r.config).dataset).name+' '+obj(obj(r.config).dataset).version+' / '+obj(obj(r.config).task).id)+'</td><td>'
      +esc(r.execution_status)+'</td><td>'+esc(r.behavioral_result)+'</td><td>'+esc(r.evaluation_validity)+'</td><td>'
      +esc(r.reward == null ? 'Unavailable' : JSON.stringify(r.reward))+'</td></tr>').join('')+'</tbody></table></div>';
}

function qualityAspectsTable(pass, names, scoring) {
  const order = Array.isArray(pass.presentation) ? pass.presentation : [];
  if (!order.length) return "";
  const cell = (index, key) => {
    const id = "candidate-" + (index + 1);
    const aspect = obj(obj(obj(pass.quality_aspects)[id])[key]);
    return statusChip(aspect.status || "unassessed")
      + '<details class="criterion-reasoning" data-key="' + esc("aspect:" + pass.pass + ":" + order[index] + ":" + key) + '"><summary>Reasoning</summary><p class="hint">Evidence: '
      + esc(aspect.basis || "none") + "</p><p>" + esc(displayName(aspect.reasoning || "No qualitative assessment was recorded for this historical candidate.", names)) + "</p></details>";
  };
  return '<h4>Qualitative aspects</h4><p class="hint">Aspect evidence supports the expanded numeric scores. Missing numeric evidence stays unassessed; functional gates are unchanged. Implementation performance is separate from agent command time.</p><div class="table-scroll" tabindex="0" role="region" aria-label="Qualitative aspects, pass ' + esc(pass.pass) + '"><table><thead><tr><th>Aspect</th>'
    + order.map((_, index) => "<th>" + esc(displayName("candidate-" + (index + 1), names)) + "</th>").join("") + "</tr></thead><tbody>"
    + QUALITY_ASPECT_KEYS.map(key => "<tr><th>" + esc(scoreAxisLabel(key, scoring)) + "</th>" + order.map((_, index) => '<td class="criterion-finding">' + cell(index, key) + "</td>").join("") + "</tr>").join("") + "</tbody></table></div>";
}
function judgeSummary(judge, labels, scoring) {
  const result = obj(obj(judge).result);
  if (!Array.isArray(result.passes) || !result.passes.length) return "";
  return '<h3>Source assessment: why quality differs</h3><p class="hint">Implementation causes and observed consequences. Full supporting evidence remains available below each explanation.</p>' + result.passes.map((pass) => {
    const names = assessmentNames(pass, labels);
    const issues = Array.isArray(pass.issues) ? pass.issues : [];
    const causes = [...new Set(issues.map((issue) => issue.candidate))].map((candidate) => issues.find((issue) => issue.candidate === candidate && issue.severity === 'critical') || issues.find((issue) => issue.candidate === candidate && issue.severity !== 'minor')).filter(Boolean);
    return '<section class="assessment-pass"><h4>Pass ' + esc(pass.pass) + " winner: " + esc(displayName(pass.winner, names)) + "</h4><p>" + esc(displayName(pass.rationale || "No reasoning recorded for this pass.", names)) + "</p>"
      + qualityAspectsTable(pass, names, scoring)
      + (causes.length ? '<ul class="assessment-issues">' + causes.map((issue) => '<li><strong>' + esc(displayName(issue.candidate, names)) + '</strong>: ' + esc(displayName(issue.detail, names)) + '</li>').join('') + '</ul>' : '')
      + '<details class="assessment-details" data-key="assessment-' + esc(pass.pass) + '"><summary>Full evidence and issues</summary>'
      + (Array.isArray(pass.evidence) ? "<ul>" + pass.evidence.map((item) => "<li>" + esc(displayName(item, names)) + "</li>").join("") + "</ul>" : "")
      + (issues.length ? '<ul class="assessment-issues">' + issues.map((issue) => '<li><strong>' + esc(displayName(issue.candidate, names)) + (issue.severity ? ": " + esc(issue.severity) : "") + "</strong><p>" + esc(displayName(issue.detail, names)) + "</p></li>").join("") + "</ul>" : "") + "</details></section>";
  }).join("");
}
function resultContent(data) {
  const state = obj(data.state), report = obj(data.report);
  const labels = setupLabels(data);
  const currentInvalidity = Array.isArray(state.invalidity_reasons) ? state.invalidity_reasons : [];
  const invalidated = currentInvalidity.length > 0;
  const invalidationNotice = invalidated ? '<div class="notice error"><strong>Interpretation invalidated</strong><p>' + esc(currentInvalidity.join("\n")) + "</p><p>Regenerate the report to update exported evidence. Recorded measurements remain available below.</p></div>" : "";
  if (data.entry.kind === "build") return "<h2>Captured build</h2><p class='hint'>Build identity is available when capture succeeds. Failed builds retain their available logs.</p>" + disclosure("Build identity and retained outcome", state);
  if (!data.state && !data.report || state.status === "prepared" && !Object.keys(obj(state.results)).length) {
    const status = obj(data.entry.job).status;
    const stopped = ["failed", "canceled", "complete"].includes(status) || obj(state.preflight).status === "failed" || obj(state.finishing).status === "failed";
    return "<h2>" + (stopped ? "No results collected" : "Preparing comparison") + "</h2><p class='hint'>"
      + (stopped ? "The operation ended before candidate results were collected. See the operation status and phase log."
        : "Preparing isolated workspaces and recording runtime metadata. Setup identities and measurements appear after preparation publishes the run state. Follow the phase log for progress.") + "</p>";
  }
  if (!Object.keys(report).length) return "<h2>Partial results</h2>" + invalidationNotice + recoveryNotice({}, state, labels) + "<p class='hint'>The report appears when the CLI generates it. Behavioral grades require verified report evidence; available measurements remain visible while work continues.</p>" + (data.entry.kind === "pair" ? metricTable({}, state, labels) : "");
  if (data.entry.kind === "pair") {
    const warnings = [...new Set([...currentInvalidity, ...(report.invalidity_reasons || []), ...Object.values(obj(report.arms)).flatMap((arm) => obj(arm.usage).warnings || [])])];
    const complete = report.measurement_complete === true && !invalidated;
    const evaluation = obj(report.evaluation ?? state.evaluation);
    const evaluationSkipped = evaluation.mode === "none";
    const evaluationNote = evaluation.mode === "reuse" ? '<p class="notice">Historical evaluation reused. Imported grades and scores are unchanged; fresh candidates use adapted historical tests. Scores retain their recorded rubrics; different rubrics cannot produce an overall quality winner.</p>'
      + '<ul>' + Object.entries(obj(evaluation.baselines)).map(([arm, baseline]) => '<li>' + esc(labels[arm]) + ': tests and assessment baseline from ' + esc(labels[baseline]) + '</li>').join("") + '</ul>' : "";
    return "<h2>Comparison results</h2>" + recoveryNotice(report, state, labels) + "<p class='hint'>" + esc(report.design || "Descriptive paired evidence") + "</p>" + evaluationNote
      + (invalidated ? invalidationNotice : verdictSummary(report, state, labels, complete))
      + (evaluationSkipped ? "" : scoreTable(report, labels) + evidenceDimensions(report, labels) + reliabilityTable(report, labels) + fixedVerifierResults(report, labels))
      + "<h3>Measurements</h3>" + metricTable(report, state, labels)
      + (warnings.length ? '<ul class="warning-list">' + warnings.map((warning) => "<li>" + esc(warning) + "</li>").join("") + "</ul>" : "")
      + (evaluationSkipped || invalidated || report.validity === "invalid" ? "" : judgeSummary(report.judge, labels, report.scoring))
      + resourceSummary(report) + (evaluationSkipped ? "" : criterionTable(report, labels))
      + disclosure(invalidated ? "Technical report, regenerate after invalidation" : "Technical report", report, labels);
  }
  if (data.entry.kind === "trials") {
    const comparisons = obj(report.baseline_comparisons ?? { current: report.current_minus_stock });
    const baseline = report.baseline_arm || "stock";
    const tables = Object.entries(comparisons).map(([arm, values]) => {
      const rows = Object.entries(obj(values)).map(([name, value]) => {
        const stats = obj(value);
        return "<tr><th>" + esc(words(name)) + "</th><td>" + metric(obj(stats.stock).mean, 3) + "</td><td>" + metric(obj(stats.current).mean, 3) + "</td><td>" + metric(obj(stats.difference).mean, 3) + "</td><td>" + metric(obj(stats.percent).mean, 2) + "</td><td>" + metric(obj(stats.difference).n) + "</td></tr>";
      }).join("");
      return "<h3>" + esc(labels[arm]) + " minus " + esc(labels[baseline]) + '</h3><div class="table-scroll" tabindex="0" role="region" aria-label="Trial statistics"><table><thead><tr><th>Metric</th><th>' + esc(labels[baseline]) + ' mean</th><th>' + esc(labels[arm]) + ' mean</th><th>Difference mean</th><th>Percent mean</th><th>Runs</th></tr></thead><tbody>' + rows + "</tbody></table></div>";
    }).join("");
    return "<h2>Trial-set results</h2><p>" + metric(report.eligible_pairs) + " eligible runs of " + metric(report.planned_pairs) + " planned.</p><p class='hint'>Unavailable metrics are excluded. These observations do not establish causality.</p>" + tables
      + disclosure("Distributions, medians and sample variation", comparisons, labels)
      + reliabilityTable(report, labels) + disclosure("Paired uncertainty over tasks", report.uncertainty) + disclosure("Guidance and launcher interaction", report.factorial)
      + disclosure("Run eligibility, results and source assessments", report.pairs, labels)
      + disclosure("Complete trial report", report, labels);
  }
  if (data.entry.kind === "suite") {
    const rows = (report.rows || []).map((row) => "<tr><th>" + esc(row.task) + "</th><td>" + esc(row.setup) + "</td><td>" + metric(row.planned) + "</td><td>" + metric(row.measured) + "</td><td>" + metric(row.both_pass) + "</td></tr>").join("");
    return "<h2>Suite results</h2><p class='hint'>Time and cost effects include eligible, complete, both-passing pairs. Macro statistics weight tasks equally.</p>"
      + '<div class="table-scroll" tabindex="0" role="region" aria-label="Suite measurements"><table><thead><tr><th>Task</th><th>Setup</th><th>Planned</th><th>Measured</th><th>Both pass</th></tr></thead><tbody>' + rows + "</tbody></table></div>"
      + reliabilityTable(report, labels) + disclosure("Paired uncertainty over tasks", report.uncertainty)
      + disclosure("Per-task time and cost effects", report.effects) + disclosure("Equal-task macro statistics", report.macro) + disclosure("Complete suite report", report);
  }
  return "<h2>Captured build</h2>" + disclosure("Build identity", state);
}
function actionFields(entry) {
  const actions = config.actions[entry.kind] || [];
  $("existing-actions").hidden = !actions.length || !entry.directory;
  if (!actions.length || !entry.directory) return;
  const names = { preflight: "Model-free preflight", run: "Run prepared pair", "prepare-trials": "Prepare fresh trials from this pair", judge: "Source assessment", finish: "Finish completed execution", report: "Generate report", remeter: "Correct usage metering", invalidate: "Invalidate interpretation", "run-trials": "Run prepared trial set", "report-trials": "Generate trial report", "run-suite": "Run prepared suite", "report-suite": "Generate suite report" };
  $("action-fields").innerHTML = select("Action", "action-command", actions.map((name) => [name, names[name]]), actions[0], "", "a") + '<div class="grid" id="action-options"></div>';
  $("a-action-command").addEventListener("change", updateActionFields);
  updateActionFields();
}
function updateActionFields() {
  const command = $("a-action-command").value;
  const setups = setupLabels(snapshot || {});
  const targetKeys = new Set(["run-dir", "trial-set", "suite-run"]);
  const fields = config.commands[command].filter((key) => !targetKeys.has(key));
  const labels = { "import-arms": "Previous arm mappings (JSON, optional)", arm: "Selected arm (optional)", "control-run": "Completed stock control directory (optional)", "control-bundle-sha256": "Control bundle SHA-256 (optional)", "recover-judge": "Recover eligible failed judge stages", "source-assessments": "Supplied source-assessment JSON (optional)", exclusions: "Usage exclusions JSON file", reason: "Invalidation reason", "output-dir": "Report output directory (optional)", count: "Fresh pair count", order: "Trial arm order", "auth-file": "Codex authentication file", "docker-bin": "Docker executable", "output-parent": "Output parent (optional)" };
  $("action-options").innerHTML = fields.map((key) => {
    if (key === "confirm-paid-inference") return check("I authorize paid inference for this action", key, "a");
    if (["recover-judge", "protect-mekugi"].includes(key)) return check(labels[key] || words(key), key, "a");
    if (key === "arm") return select("Selected setup (optional)", key, [["", "All setups"], ...Object.entries(setups)], "", "", "a");
    if (key === "evaluation-mode") return select("Evaluation mode", key, [["", "Default"], ["fresh", "Full evaluation (grade and judge)"], ["reuse", "Reuse historical evaluation"], ["none", "Model only (skip grading and judging)"]], "", "", "a");
    if (key === "order") return select(labels[key], key, [["concurrent", "Concurrent"], ["alternating", "Alternating"]], "concurrent", "", "a");
    return field(labels[key] || words(key), key, key === "count" ? "2" : config.defaults[key] || "", key === "count" ? "number" : "text", "", "a");
  }).join("");
  $("action-status").textContent = "";
}
function actionRequest() {
  if (snapshot?.entry.id !== selected) {
    showNotice("action-status", "Load the selected evidence before starting an action", true);
    return null;
  }
  const options = formOptions($("action-form"));
  const command = options["action-command"];
  delete options["action-command"];
  return { command, options, entryId: selected };
}
function renderArtifacts() {
  const filter = $("artifact-filter").value.toLowerCase();
  const signature = JSON.stringify([selected, artifactItems, filter]);
  if (signature === artifactSignature) return;
  artifactSignature = signature;
  const matches = artifactItems.filter((file) => file.path.toLowerCase().includes(filter));
  $("artifact-note").textContent = artifactItems.length ? "Showing " + matches.length + " of " + artifactItems.length + " evidence files (up to 500). Private homes and authentication stores stay excluded." : "Reports, patches and logs appear as the CLI writes them.";
  $("artifacts").innerHTML = "<ul>" + matches.map((file) => '<li><a href="/api/entries/' + selected + "/artifacts?path=" + encodeURIComponent(file.path) + '">' + esc(file.path) + '</a> <span class="hint">(' + metric(file.bytes) + " bytes)</span></li>").join("") + "</ul>";
}
async function copyReference() {
  const field = $("run-reference"), reference = field.value;
  if (!reference) return;
  try {
    await navigator.clipboard.writeText(reference);
    if (field.value === reference) showNotice("reference-status", "Evidence reference copied, including the absolute directory.");
  } catch {
    if (field.value !== reference) return;
    field.hidden = false; field.focus(); field.select();
    showNotice("reference-status", "Clipboard unavailable. Copy the selected reference below.");
  }
}
function renderSnapshot(data) {
  snapshot = data;
  const labels = setupLabels(data);
  const entry = data.entry, state = obj(data.state), job = obj(entry.job);
  $("run-title").textContent = entry.title;
  $("run-directory").textContent = entry.directory || "Preparing the local environment; the evidence directory will appear here.";
  $("copy-reference").disabled = !entry.directory;
  $("compare-head").hidden = entry.kind !== "pair" || state.status !== "complete";
  $("run-reference").value = entry.directory ? `${entry.title}\nEvidence directory: ${entry.directory}\nWorkbench entry: ${entry.id}` : "";
  $("stop-operation").hidden = activeId !== entry.id;
  $("stop-operation").disabled = job.status === "stopping";
  $("stop-operation").textContent = job.status === "stopping" ? "Stopping and retaining evidence…" : "Stop operation";
  const statuses = obj(state.arm_attempts);
  const errors = [job.error, state.error, obj(state.preflight).error, obj(state.finishing).error, obj(state.judge).error].filter(Boolean);
  const phaseItems = entry.kind === "pair" && !data.state ? [["Preparation", job.status || "Preparing"]] : entry.kind === "pair" ? [
    ["Preflight", obj(state.preflight).status || "Not started", TONES[obj(state.preflight).status]],
    ...Object.keys(labels).map(arm => [labels[arm] + " execution", ...executionStatus(statuses[arm], obj(state.results)[arm])]),
    ["Source assessment", obj(state.judge).status || "Not started", TONES[obj(state.judge).status]],
    ["Report finishing", obj(state.finishing).status || (data.report ? "Report available" : "Not started"), TONES[obj(state.finishing).status]],
  ] : [["Evidence", state.status || "Preparing"], ["Operation", job.status || "Attached"], ["Completed children", data.children.filter((child) => child.status === "complete").length + " of " + data.children.length], ["Report", data.report ? "Available" : "Not yet generated"]];
  $("run-status").innerHTML = '<div class="status-line"><span class="badge ' + esc(job.status || state.status || "prepared") + '">' + esc(job.status || "attached") + "</span><span>Evidence: " + esc(state.status || "not yet prepared") + '</span><span>Operation elapsed: <span id="operation-elapsed"></span></span></div>'
    + '<div class="phases">' + phaseItems.map(([title, value, tone]) => "<div><strong>" + esc(title) + '</strong><span class="' + esc(tone || "") + '">' + esc(value) + "</span></div>").join("") + "</div>"
    + (errors.length ? '<p class="notice error">' + esc([...new Set(errors)].join("\n")) + "</p>" : "");
  renderElapsed();
  const log = $("phase-log");
  const atBottom = log.scrollHeight - log.clientHeight - log.scrollTop < 40;
  log.textContent = job.log || "No phase messages from this server operation. Attached runs expose persisted state and setup output below.";
  if ($("follow-log").checked && atBottom) log.scrollTop = log.scrollHeight;
  const live = Object.entries(obj(entry.kind === "pair" ? data.live_html : data.live));
  const keys = live.map(([arm]) => arm).join(",");
  if (liveKeys !== keys) {
    $("live-output").innerHTML = live.map(([arm]) => '<details class="panel" open><summary></summary><div tabindex="0" role="region" class="' + (entry.kind === "pair" ? "rendered-output" : "log") + '" data-live="' + esc(arm) + '"></div></details>').join("");
    liveKeys = keys;
  }
  for (const [arm, text] of live) {
    const element = $("live-output").querySelector('[data-live="' + arm + '"]');
    element.previousElementSibling.textContent = (arm.startsWith("build") ? words(arm) : labels[arm] || "Setup unavailable") + " output";
    element.setAttribute("aria-label", element.previousElementSibling.textContent);
    const wasAtBottom = element.scrollHeight - element.clientHeight - element.scrollTop < 40;
    if (entry.kind === "pair") {
      const html = obj(data.live_html)[arm] || '<p class="hint">Waiting for readable output…</p>';
      if (element.innerHTML !== html) element.innerHTML = html;
    } else if (element.textContent !== text) element.textContent = text;
    if ($("follow-log").checked && wasAtBottom) element.scrollTop = element.scrollHeight;
  }
  if (childSignature !== JSON.stringify(data.children)) {
    $("children").innerHTML = data.children.map((child) => '<button data-entry="' + child.id + '"><strong>' + esc(child.title) + "</strong> · " + esc(child.status || "preparing") + (child.error ? '<span class="error"> ' + esc(child.error) + "</span>" : "") + "</button>").join("");
    childSignature = JSON.stringify(data.children);
  }
  const signature = JSON.stringify([data.report, data.arm_labels, Boolean(data.state), job.status, entry.kind === "build" ? state : state.results, state.preflight?.status, state.invalidity_reasons]);
  if (reportSignature !== signature) {
    const key = (detail) => detail.dataset.key || detail.querySelector("summary").textContent;
    const opened = [...$("results").querySelectorAll("details[open]")].map(key);
    $("results").innerHTML = resultContent(data);
    for (const detail of $("results").querySelectorAll("details")) if (opened.includes(key(detail))) detail.open = true;
    bindTrees($("results"), opened);
    reportSignature = signature;
  }
  if (stateSignature !== JSON.stringify([state, labels])) {
    $("state-details").innerHTML = '<div class="tree">' + tree(state, 0, labels) + "</div>"; stateSignature = JSON.stringify([state, labels]);
    bindTrees($("state-details"));
  }
  artifactItems = data.artifacts; renderArtifacts();
  if (actionEntry !== entry.id + entry.kind + Boolean(entry.directory)) {
    actionFields(entry); actionEntry = entry.id + entry.kind + Boolean(entry.directory);
  }
  for (const option of $("a-arm")?.options || []) if (option.value) option.textContent = labels[option.value];
  $("start-action").disabled = busy || Boolean(activeId);
  $("updated-at").textContent = $("watch-enabled").checked ? "Updated " + new Date().toLocaleTimeString() : "Evidence updates paused. Operation status stays live.";
  $("watch-error").textContent = "";
}
async function selectEntry(id) {
  selected = id; reportSignature = undefined; stateSignature = undefined; actionEntry = undefined;
  snapshot = undefined; latestSnapshot = undefined;
  $("start-action").disabled = true; $("existing-actions").hidden = true;
  $("run-title").textContent = "Loading selected evidence…";
  $("run-directory").textContent = "";
  $("copy-reference").disabled = true;
  $("run-reference").value = ""; $("run-reference").hidden = true;
  $("reference-status").hidden = true;
  for (const element of ["run-status", "results", "action-fields", "live-output", "children", "artifacts", "state-details"]) $(element).replaceChildren();
  $("phase-log").textContent = "Loading selected evidence…";
  liveKeys = undefined; childSignature = undefined; artifactSignature = undefined;
  $("launch-view").hidden = true; $("watch-view").hidden = false;
  $("artifact-filter").value = "";
  history.replaceState(null, "", "#" + id);
  connectEvents();
}
function renderEntries(data) {
  activeId = data.active;
  const signature = JSON.stringify([selected, data.entries.map((entry) => [entry.id, entry.title, entry.kind, obj(entry.job).status])]);
  if (listSignature !== signature) {
    $("run-list").innerHTML = data.entries.length ? data.entries.map((entry) => '<button data-entry="' + entry.id + '" aria-current="' + (selected === entry.id) + '"><strong>' + esc(entry.title) + "</strong><small>" + esc(entry.kind + " · " + (obj(entry.job).status || "attached evidence")) + "</small></button>").join("") : "<p class='hint'>No runs yet. Set up a comparison or attach retained evidence.</p>";
    listSignature = signature;
  }
  $("stop-operation").hidden = activeId !== selected;
  updateConsent();
}
function renderElapsed() {
  const element = $("operation-elapsed");
  if (!element || snapshot?.entry.id !== selected) return;
  const job = obj(snapshot.entry.job);
  element.textContent = job.startedAt ? duration(Date.parse(job.finishedAt || new Date().toISOString()) - Date.parse(job.startedAt)) : "Not measured by this server";
}
function applySnapshotDelta(value, change) {
  if (Object.hasOwn(change, "value")) return change.value;
  if (!change.children) return undefined;
  const result = Array.isArray(value) ? value.slice(0, change.length ?? value.length) : { ...value };
  for (const [key, patch] of Object.entries(change.children)) {
    const next = applySnapshotDelta(value != null && Object.hasOwn(value, key) ? value[key] : undefined, patch);
    if (next === undefined) delete result[key];
    else Object.defineProperty(result, key, { value: next, enumerable: true, configurable: true, writable: true });
  }
  return result;
}
function connectEvents() {
  eventStream?.close();
  const id = selected;
  const stream = new EventSource("/api/events" + (id ? "?entry=" + encodeURIComponent(id) : ""));
  eventStream = stream;
  const current = () => eventStream === stream && selected === id;
  stream.addEventListener("session", async (event) => {
    const session = JSON.parse(event.data);
    if (!current() || session.id === config.token && (!id || session.attached)) return;
    const directory = latestSnapshot?.entry.directory || snapshot?.entry.directory;
    try {
      const fresh = await api("config");
      if (!current()) return;
      config = fresh;
      if (id && directory) {
        const entry = await api("attach", { directory });
        if (current()) await selectEntry(entry.id);
      } else if (id) {
        $("watch-error").textContent = "This selection is no longer attached. Choose its evidence directory to continue.";
      }
    } catch (error) {
      if (current()) $("connection").textContent = "Recovery failed: " + error.message;
    }
  });
  stream.addEventListener("entries", (event) => {
    if (!current()) return;
    renderEntries(JSON.parse(event.data));
    $("connection").textContent = activeId ? "Local service · operation active" : "Local service · ready";
  });
  const receiveSnapshot = (data) => {
    latestSnapshot = data;
    $("watch-error").textContent = "";
    if ($("watch-enabled").checked || !snapshot || data.entry.job?.status !== snapshot.entry.job?.status) renderSnapshot(data);
  };
  stream.addEventListener("snapshot", (event) => {
    if (current()) receiveSnapshot(JSON.parse(event.data));
  });
  stream.addEventListener("snapshot-patch", (event) => {
    if (current() && latestSnapshot) receiveSnapshot(applySnapshotDelta(latestSnapshot, JSON.parse(event.data)));
  });
  stream.addEventListener("snapshot-error", (event) => {
    if (current()) $("watch-error").textContent = JSON.parse(event.data).error;
  });
  stream.onerror = () => {
    if (current()) $("connection").textContent = "Connection lost. Reconnecting automatically.";
  };
}
async function init() {
  try {
    if (window.matchMedia("(max-width: 960px)").matches) $("evidence-nav").open = false;
    config = await api("config");
    drawLaunch();
    const followLocation = () => {
      const hash = location.hash.slice(1);
      if (/^[a-f0-9-]+$/.test(hash)) {
        if (hash !== selected) return selectEntry(hash).catch((error) => showNotice("watch-error", error.message, true));
      } else {
        selected = undefined;
        $("launch-view").hidden = false; $("watch-view").hidden = true;
        connectEvents();
      }
    };
    $("new-run").addEventListener("click", () => { history.replaceState(null, "", "/"); followLocation(); });
    window.addEventListener("hashchange", followLocation);
    document.addEventListener("click", (event) => {
      const button = event.target.closest("[data-entry]");
      if (button) selectEntry(button.dataset.entry).catch((error) => showNotice("watch-error", error.message, true));
    });
    $("prepare-only").addEventListener("change", () => { $("paid-consent").checked = false; updateConsent(); });
    $("paid-consent").addEventListener("change", updateConsent);
    $("check-inputs").addEventListener("click", () => perform("input-status", "check", launchRequest()));
    $("launch-form").addEventListener("submit", (event) => { event.preventDefault(); perform("input-status", "start", launchRequest()); });
    $("action-form").addEventListener("submit", (event) => { event.preventDefault(); perform("action-status", "start", actionRequest()); });
    $("check-action").addEventListener("click", () => perform("action-status", "check", actionRequest()));
    $("attach-form").addEventListener("submit", async (event) => {
      event.preventDefault(); $("attach-error").textContent = "Checking evidence directory…";
      try { const entry = await api("attach", { directory: $("attach-directory").value }); $("attach-error").textContent = ""; await selectEntry(entry.id); }
      catch (error) { $("attach-error").textContent = error.message; }
    });
    $("stop-operation").addEventListener("click", async () => {
      $("stop-operation").disabled = true;
      try { await api("entries/" + selected + "/stop", {}); }
      catch (error) { $("watch-error").textContent = error.message; $("stop-operation").disabled = false; }
    });
    $("copy-reference").addEventListener("click", copyReference);
    $("compare-head").addEventListener("click", (event) => compareAgainstHead(snapshot.entry.directory, "reference-status", event.currentTarget));
    $("artifact-filter").addEventListener("input", renderArtifacts);
    $("watch-enabled").addEventListener("change", () => { if ($("watch-enabled").checked && latestSnapshot) renderSnapshot(latestSnapshot); else $("updated-at").textContent = "Evidence updates paused. Operation status stays live."; });
    await followLocation();
    setInterval(renderElapsed, 1000);
    window.addEventListener("pagehide", () => eventStream?.close());
    window.addEventListener("pageshow", (event) => { if (event.persisted) connectEvents(); });
  } catch (error) { $("connection").textContent = "Cannot connect: " + error.message; }
}
init();
