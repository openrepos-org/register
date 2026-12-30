const state = {
  registry: null,
  activeTab: "claims",
  toastTimer: null,
};

const $ = (id) => document.getElementById(id);

function showToast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function copyText(text, label = "Copied to clipboard") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
  } catch {
    showToast("Clipboard unavailable — select and copy manually.");
  }
}

function downloadRegisterJson() {
  if (!state.registry) return;
  const content = `${JSON.stringify(state.registry.register, null, 2)}\n`;
  const blob = new Blob([content], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "register.json";
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  showToast("Downloaded register.json");
}

function isSafeHttpsUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

async function fetchJson(url, options) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll(".tab").forEach((btn) => {
    const isActive = btn.dataset.tab === tabName;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-selected", String(isActive));
  });
  document.querySelectorAll(".panel").forEach((panel) => {
    panel.classList.toggle("hidden", panel.id !== `panel-${tabName}`);
  });
  if (tabName === "dns") {
    loadDnsPreview();
  }
}

function populateDomainSelects(domains) {
  const filterSelect = $("filter-domain");
  const currentFilter = filterSelect.value;
  filterSelect.replaceChildren(el("option", "", "All domains"));
  filterSelect.firstChild.value = "";
  for (const domain of domains) {
    const opt = el("option", "", domain);
    opt.value = domain;
    filterSelect.append(opt);
  }
  filterSelect.value = domains.includes(currentFilter) ? currentFilter : "";

  const formSelect = $("input-domain");
  const currentForm = formSelect.value;
  formSelect.replaceChildren();
  for (const domain of domains) {
    const opt = el("option", "", domain);
    opt.value = domain;
    formSelect.append(opt);
  }
  formSelect.value = domains.includes(currentForm) ? currentForm : "openrepos.org";
}

function renderSummary() {
  const { stats } = state.registry;
  $("stat-claims").textContent = String(stats.totalClaims);
  $("stat-domains").textContent = String(stats.domainCount);
  $("stat-targets").textContent = String(stats.patternCount);
  $("stat-reserved").textContent = String(stats.reservedCount);

  const badge = $("draft-badge");
  if (stats.draftChanges > 0) {
    badge.textContent = `${stats.draftChanges} draft change${stats.draftChanges === 1 ? "" : "s"}`;
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }
}

function renderClaims() {
  const query = $("search-claims").value.trim().toLowerCase();
  const domainFilter = $("filter-domain").value;
  const container = $("claims-list");
  container.replaceChildren();

  const filtered = state.registry.claims.filter((claim) => {
    if (domainFilter && claim.domain !== domainFilter) return false;
    if (!query) return true;
    return (
      claim.fqdn.toLowerCase().includes(query) ||
      claim.repo.toLowerCase().includes(query) ||
      claim.target.toLowerCase().includes(query)
    );
  });

  if (filtered.length === 0) {
    container.append(el("div", "empty-state", "No matching claims found."));
    return;
  }

  for (const claim of filtered) {
    const card = el("article", "claim-card");

    const top = el("div", "claim-top");
    const fqdnLink = el("span", "claim-fqdn", claim.fqdn);
    const actions = el("div", "button-group");

    const copyBtn = el("button", "btn btn-secondary btn-sm", "Copy Snippet");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", () => {
      const entry = claim.txt
        ? { repo: claim.repo, target: claim.target, txt: claim.txt }
        : { repo: claim.repo, target: claim.target };
      copyText(JSON.stringify({ [claim.subdomain]: entry }, null, 2), `Copied ${claim.fqdn} snippet`);
    });

    const removeBtn = el("button", "btn btn-danger btn-sm", "Remove Draft");
    removeBtn.type = "button";
    removeBtn.addEventListener("click", () => deleteClaim(claim.domain, claim.subdomain));

    actions.append(copyBtn, removeBtn);
    top.append(fqdnLink, actions);

    const meta = el("div", "claim-meta");

    const repoItem = el("div", "meta-item");
    repoItem.append(el("span", "meta-label", "Repository"));
    if (isSafeHttpsUrl(claim.repo)) {
      const repoAnchor = el("a", "meta-value mono", claim.repo);
      repoAnchor.href = claim.repo;
      repoAnchor.rel = "noopener noreferrer";
      repoItem.append(repoAnchor);
    } else {
      repoItem.append(el("span", "meta-value mono", claim.repo));
    }

    const targetItem = el("div", "meta-item");
    targetItem.append(
      el("span", "meta-label", "CNAME Target"),
      el("span", "meta-value mono", claim.target),
    );

    meta.append(repoItem, targetItem);

    if (claim.txt) {
      const txtItem = el("div", "meta-item");
      txtItem.append(
        el("span", "meta-label", "TXT Verification"),
        el("span", "meta-value mono", `${claim.txt.name}.${claim.fqdn} = ${claim.txt.value}`),
      );
      meta.append(txtItem);
    }

    card.append(top, meta);
    container.append(card);
  }
}

function renderRules() {
  const { domains, targets, reserved, stats } = state.registry;

  const domainsList = $("domains-list");
  domainsList.replaceChildren();
  for (const domain of domains) {
    const li = el("li");
    const count = stats.perDomain[domain] ?? 0;
    li.append(el("span", "", domain), el("span", "muted-count", `${count} claim${count === 1 ? "" : "s"}`));
    domainsList.append(li);
  }

  const targetsList = $("targets-list");
  targetsList.replaceChildren();
  for (const pattern of targets.patterns ?? []) {
    const li = el("li");
    li.append(el("span", "", pattern), el("span", "muted-count", "pattern"));
    targetsList.append(li);
  }
  for (const host of targets.custom ?? []) {
    const li = el("li");
    li.append(el("span", "", host), el("span", "muted-count", "custom"));
    targetsList.append(li);
  }

  const reservedGrid = $("reserved-grid");
  reservedGrid.replaceChildren();
  for (const name of reserved) {
    reservedGrid.append(el("div", "reserved-item", name));
  }
}

function renderFullJson() {
  $("full-json").textContent = JSON.stringify(state.registry.register, null, 2);
}

function createSnippetBlock(title, content) {
  const wrap = el("div", "snippet-block");
  const header = el("div", "snippet-header");
  const copyBtn = el("button", "btn btn-secondary btn-sm", "Copy");
  copyBtn.type = "button";
  copyBtn.addEventListener("click", () => copyText(content, `Copied ${title}`));
  header.append(el("span", "", title), copyBtn);
  const pre = el("pre", "code-box", content);
  wrap.append(header, pre);
  return wrap;
}

function renderValidationResult(result) {
  const container = $("validation-result");
  container.className = "";
  container.replaceChildren();

  if (result.valid) {
    container.append(
      el("div", "alert alert-ok", result.saved
        ? `Valid and added ${result.fqdn} to the working draft.`
        : `Valid claim for ${result.fqdn}. Ready to add to draft or open a PR.`),
    );
  } else {
    const box = el("div", "alert alert-err");
    box.append(el("strong", "", `Validation failed (${result.errors.length} error${result.errors.length === 1 ? "" : "s"}):`));
    const list = el("ul");
    for (const msg of result.errors) {
      list.append(el("li", "", msg));
    }
    box.append(list);
    container.append(box);
  }

  if (result.warnings?.length) {
    const warnBox = el("div", "alert alert-warn");
    warnBox.append(el("strong", "", "Notes:"));
    const list = el("ul");
    for (const msg of result.warnings) {
      list.append(el("li", "", msg));
    }
    warnBox.append(list);
    container.append(warnBox);
  }

  if (result.snippet) {
    container.append(createSnippetBlock("register.json entry", result.snippet));
  }
  if (result.badges?.dynamic) {
    container.append(createSnippetBlock("Dynamic Shields.io README Badge", result.badges.dynamic));
  }
  if (result.badges?.static) {
    container.append(createSnippetBlock("Static Shields.io README Badge", result.badges.static));
  }
  if (result.dnsRecords?.length) {
    const lines = result.dnsRecords.map((r) => `${r.type}  ${r.name}  →  ${r.content}  (dns-only)`);
    container.append(createSnippetBlock("Cloudflare DNS Records", lines.join("\n")));
  }
}

function getFormPayload() {
  const txtName = $("input-txt-name").value.trim();
  const txtValue = $("input-txt-value").value.trim();
  const payload = {
    domain: $("input-domain").value,
    subdomain: $("input-subdomain").value.trim().toLowerCase(),
    repo: $("input-repo").value.trim(),
    target: $("input-target").value.trim().toLowerCase(),
  };
  if (txtName || txtValue) {
    payload.txt = { name: txtName, value: txtValue };
  }
  return payload;
}

async function handleValidate(event) {
  event.preventDefault();
  const { data } = await fetchJson("/api/validate", {
    method: "POST",
    body: JSON.stringify(getFormPayload()),
  });
  renderValidationResult(data);
}

async function handleSaveDraft() {
  const { data } = await fetchJson("/api/claims", {
    method: "POST",
    body: JSON.stringify(getFormPayload()),
  });
  renderValidationResult(data);
  if (data.saved) {
    await loadRegistry();
    showToast(`Added ${data.fqdn} to draft`);
  }
}

async function deleteClaim(domain, subdomain) {
  const { ok, data } = await fetchJson(
    `/api/claims/${encodeURIComponent(domain)}/${encodeURIComponent(subdomain)}`,
    { method: "DELETE" },
  );
  if (!ok) {
    showToast(data.error || "Could not remove claim.");
    return;
  }
  await loadRegistry();
  showToast(`Removed ${subdomain}.${domain} from draft`);
}

async function runCliValidator() {
  const output = $("validate-output");
  output.textContent = "Running node scripts/validate.mjs ...";
  const { data } = await fetchJson("/api/validate-registry", { method: "POST" });
  output.textContent = data.output || (data.ok ? "OK" : "Validation failed.");
  showToast(data.ok ? "Validator passed" : "Validator reported errors");
}

async function loadDnsPreview() {
  const list = $("dns-diff-list");
  list.replaceChildren();
  const prune = $("chk-prune").checked;
  const { ok, data } = await fetchJson("/api/sync-dns/preview", {
    method: "POST",
    body: JSON.stringify({ prune }),
  });

  if (!ok) {
    list.append(el("div", "empty-state", "Failed to compute DNS preview."));
    return;
  }

  if (!data.changes.length) {
    list.append(
      el(
        "div",
        "empty-state",
        "No DNS record changes between baseline register.json and the current draft.",
      ),
    );
    return;
  }

  for (const ch of data.changes) {
    const symbol = ch.op === "add" ? "+" : ch.op === "update" ? "~" : "-";
    const cls = ch.op === "add" ? "diff-add" : ch.op === "update" ? "diff-update" : "diff-delete";
    const text =
      ch.op === "update"
        ? `${symbol} ${ch.type} ${ch.name}  ${ch.from}  →  ${ch.content}`
        : `${symbol} ${ch.type} ${ch.name}  →  ${ch.content}`;
    list.append(el("div", `diff-row ${cls}`, text));
  }
}

async function handleResetDraft() {
  const { ok } = await fetchJson("/api/reset", { method: "POST" });
  if (ok) {
    await loadRegistry();
    await loadDnsPreview();
    showToast("Draft reset to register.json");
  }
}

async function loadRegistry() {
  const { ok, data } = await fetchJson("/api/registry");
  if (!ok) {
    showToast("Failed to load registry data.");
    return;
  }
  state.registry = data;
  populateDomainSelects(data.domains);
  renderSummary();
  renderClaims();
  renderRules();
  renderFullJson();
  if (state.activeTab === "dns") {
    loadDnsPreview();
  }
}

function bindEvents() {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  $("search-claims").addEventListener("input", renderClaims);
  $("filter-domain").addEventListener("change", renderClaims);
  $("claim-form").addEventListener("submit", handleValidate);
  $("btn-save-draft").addEventListener("click", handleSaveDraft);
  $("btn-run-validate").addEventListener("click", runCliValidator);
  $("chk-prune").addEventListener("change", loadDnsPreview);
  $("btn-copy-json").addEventListener("click", () => {
    if (state.registry) {
      copyText(JSON.stringify(state.registry.register, null, 2), "Copied register.json");
    }
  });
  $("btn-download-json").addEventListener("click", downloadRegisterJson);
  $("btn-export-top").addEventListener("click", downloadRegisterJson);
  $("btn-reset-draft").addEventListener("click", handleResetDraft);
}

bindEvents();
loadRegistry();
