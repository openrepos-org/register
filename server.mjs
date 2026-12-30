import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import express from "express";

import {
  SUBDOMAIN_PATTERN,
  TARGET_PATTERN,
  TXT_NAME_PATTERN,
  TXT_VALUE_PATTERN,
  domains,
  eachClaim,
  isAllowedTarget,
  normalizeRepo,
  readJson,
  reserved,
  rootDir,
} from "./scripts/lib.mjs";

const execFileAsync = promisify(execFile);

const PORT = Number.parseInt(process.env.PORT ?? "3000", 10) || 3000;
const HOST = "0.0.0.0";
const REPO_URL_PATTERN = /^https:\/\/github\.com\/[^/]+\/[^/]+$/;
const WILDCARD_CONTENT = "192.0.2.1";
const COMMENT = "openrepos-register";
const WILDCARD_COMMENT = "openrepos-wildcard";

const targets = readJson("targets.json");
const schema = readJson("schema/register.schema.json");
const reservedList = readJson("reserved.json").reserved;

function cloneRegister(source) {
  return JSON.parse(JSON.stringify(source));
}

function loadDiskRegister() {
  return readJson("register.json");
}

// Keep interactive edits in memory so the repository's register.json remains untouched.
let baselineRegister = loadDiskRegister();
let draftRegister = cloneRegister(baselineRegister);

function flattenClaims(register) {
  const list = [];
  for (const [domain, subdomain, claim] of eachClaim(register)) {
    list.push({
      domain,
      subdomain,
      fqdn: `${subdomain}.${domain}`,
      repo: claim.repo,
      target: claim.target,
      txt: claim.txt ?? null,
    });
  }
  return list.sort((a, b) => a.fqdn.localeCompare(b.fqdn));
}

function buildBadges(domain, subdomain) {
  const fqdn = `${subdomain}.${domain}`;
  const encodedLabel = fqdn.replace(/-/g, "--");
  return {
    dynamic: `[![OpenRepos](https://img.shields.io/endpoint?url=https://openrepos.org/status/${fqdn}.json&style=flat-square)](https://${fqdn}/)`,
    static: `[![OpenRepos](https://img.shields.io/badge/openrepos.org-${encodedLabel}-blue?style=flat-square)](https://${fqdn}/)`,
  };
}

function buildDnsRecordsForClaim(domain, subdomain, claim) {
  const name = `${subdomain}.${domain}`;
  const records = [
    {
      type: "CNAME",
      name,
      content: claim.target,
      proxied: false,
      ttl: 1,
      comment: COMMENT,
    },
  ];
  if (claim.txt) {
    records.push({
      type: "TXT",
      name: `${claim.txt.name}.${name}`,
      content: claim.txt.value,
      proxied: false,
      ttl: 1,
      comment: COMMENT,
    });
  }
  return records;
}

function validateCandidateClaim(input, currentRegister) {
  const errors = [];
  const warnings = [];

  const domain = typeof input?.domain === "string" ? input.domain.trim().toLowerCase() : "";
  const subdomain = typeof input?.subdomain === "string" ? input.subdomain.trim().toLowerCase() : "";
  const repo = typeof input?.repo === "string" ? input.repo.trim() : "";
  const target = typeof input?.target === "string" ? input.target.trim().toLowerCase() : "";
  const includeTxt = Boolean(input?.txt && (input.txt.name || input.txt.value));

  if (!domains.includes(domain)) {
    errors.push(`Domain "${domain || "(empty)"}" is not one of the 7 supported domains.`);
  }

  if (!SUBDOMAIN_PATTERN.test(subdomain)) {
    errors.push("Subdomain must be 3–63 chars, lowercase a-z, 0-9, or hyphen, and cannot start or end with a hyphen.");
  } else if (reserved.has(subdomain)) {
    errors.push(`"${subdomain}" is a reserved subdomain name (see reserved.json).`);
  }

  if (!REPO_URL_PATTERN.test(repo)) {
    errors.push("Repository URL must match https://github.com/<owner>/<repo>.");
  } else {
    const normalizedCandidate = normalizeRepo(repo);
    for (const [existingDomain, existingSub, existingClaim] of eachClaim(currentRegister)) {
      if (existingDomain === domain && existingSub === subdomain) continue;
      if (typeof existingClaim?.repo === "string" && normalizeRepo(existingClaim.repo) === normalizedCandidate) {
        errors.push(`Repository already claimed at ${existingSub}.${existingDomain} — one subdomain per project.`);
        break;
      }
    }
  }

  if (!TARGET_PATTERN.test(target)) {
    errors.push("Target must be a valid hostname (e.g. octocat.github.io).");
  } else if (!isAllowedTarget(target, targets)) {
    errors.push(
      `Target "${target}" is not on the hosting-provider allowlist in targets.json. Add it to targets.json#custom in a PR with a reason.`,
    );
  }

  let txt;
  if (includeTxt) {
    const txtName = typeof input.txt?.name === "string" ? input.txt.name.trim() : "";
    const txtValue = typeof input.txt?.value === "string" ? input.txt.value.trim() : "";
    if (!TXT_NAME_PATTERN.test(txtName)) {
      errors.push('TXT name must be a single DNS label starting with "_" (2–63 chars, a-z0-9_-).');
    }
    if (!TXT_VALUE_PATTERN.test(txtValue)) {
      errors.push("TXT value must be 1–255 printable ASCII characters.");
    }
    txt = { name: txtName, value: txtValue };
  }

  if (target.endsWith(".gitlab.io") && !includeTxt) {
    warnings.push("GitLab Pages requires a TXT verification record (_gitlab-pages-verification-code).");
  }
  if ((target.endsWith(".vercel.app") || target.endsWith(".vercel-dns.com") || target.endsWith(".netlify.app")) && !includeTxt) {
    warnings.push("This provider sometimes requires a TXT verification record — check your project's domain settings.");
  }
  if (domains.includes(domain) && currentRegister?.[domain]?.[subdomain]) {
    warnings.push(`${subdomain}.${domain} already exists in the working draft; saving will update it.`);
  }

  const claim = txt ? { repo, target, txt } : { repo, target };
  const snippet = domain && subdomain
    ? JSON.stringify({ [domain]: { [subdomain]: claim } }, null, 2)
    : null;

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    domain,
    subdomain,
    fqdn: domain && subdomain ? `${subdomain}.${domain}` : "",
    claim,
    snippet,
    badges: domain && subdomain ? buildBadges(domain, subdomain) : null,
    dnsRecords: domain && subdomain && target ? buildDnsRecordsForClaim(domain, subdomain, claim) : [],
  };
}

function computeDnsSyncPreview(baseReg, workingReg, prune) {
  const changes = [];
  const zones = [];

  for (const domain of domains) {
    const baseBucket = baseReg?.[domain] ?? {};
    const draftBucket = workingReg?.[domain] ?? {};

    const baseRecords = new Map();
    for (const [sub, claim] of Object.entries(baseBucket)) {
      const name = `${sub}.${domain}`;
      baseRecords.set(name, { type: "CNAME", content: claim.target, comment: COMMENT });
      if (claim.txt?.name) {
        baseRecords.set(`${claim.txt.name}.${name}`, {
          type: "TXT",
          content: claim.txt.value,
          comment: COMMENT,
        });
      }
    }

    const wantedNames = new Set();
    const zoneRecords = [];

    for (const [sub, claim] of Object.entries(draftBucket)) {
      const name = `${sub}.${domain}`;
      wantedNames.add(name);
      const existing = baseRecords.get(name);
      zoneRecords.push({ type: "CNAME", name, content: claim.target, proxied: false, comment: COMMENT });

      if (!existing) {
        changes.push({ op: "add", domain, type: "CNAME", name, content: claim.target, proxied: false });
      } else if (existing.content !== claim.target) {
        changes.push({
          op: "update",
          domain,
          type: "CNAME",
          name,
          from: existing.content,
          content: claim.target,
          proxied: false,
        });
      }

      if (claim.txt?.name) {
        const txtName = `${claim.txt.name}.${name}`;
        wantedNames.add(txtName);
        const existingTxt = baseRecords.get(txtName);
        zoneRecords.push({ type: "TXT", name: txtName, content: claim.txt.value, proxied: false, comment: COMMENT });

        if (!existingTxt) {
          changes.push({ op: "add", domain, type: "TXT", name: txtName, content: claim.txt.value, proxied: false });
        } else if (existingTxt.content !== claim.txt.value) {
          changes.push({
            op: "update",
            domain,
            type: "TXT",
            name: txtName,
            from: existingTxt.content,
            content: claim.txt.value,
            proxied: false,
          });
        }
      }
    }

    if (prune) {
      for (const [name, rec] of baseRecords.entries()) {
        if (!wantedNames.has(name)) {
          changes.push({ op: "delete", domain, type: rec.type, name, content: rec.content });
        }
      }
    }

    zones.push({
      domain,
      wildcard: { type: "A", name: `*.${domain}`, content: WILDCARD_CONTENT, proxied: true, comment: WILDCARD_COMMENT },
      records: zoneRecords,
    });
  }

  return {
    dryRun: true,
    prune,
    cloudflareConfigured: Boolean(process.env.CLOUDFLARE_API_TOKEN),
    githubConfigured: Boolean(process.env.GITHUB_TOKEN),
    changes,
    zones,
  };
}

function parseValidateAnnotations(output) {
  const errors = [];
  const warnings = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("::error ")) {
      const idx = line.indexOf("::", 2);
      if (idx !== -1) errors.push(line.slice(idx + 2));
    } else if (line.startsWith("::warning ")) {
      const idx = line.indexOf("::", 2);
      if (idx !== -1) warnings.push(line.slice(idx + 2));
    }
  }
  return { errors, warnings };
}

function countDraftDiff(baseReg, workingReg) {
  const baseClaims = new Map(flattenClaims(baseReg).map((c) => [c.fqdn, JSON.stringify(c)]));
  const draftClaims = new Map(flattenClaims(workingReg).map((c) => [c.fqdn, JSON.stringify(c)]));
  let modified = 0;
  for (const [fqdn, serialized] of draftClaims) {
    if (baseClaims.get(fqdn) !== serialized) modified += 1;
  }
  for (const fqdn of baseClaims.keys()) {
    if (!draftClaims.has(fqdn)) modified += 1;
  }
  return modified;
}

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "64kb" }));

app.use("/assets", express.static(path.join(rootDir, "assets"), { maxAge: "1h" }));
app.use(express.static(path.join(rootDir, "public")));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/registry", (_req, res) => {
  const claims = flattenClaims(draftRegister);
  const perDomain = Object.fromEntries(
    domains.map((domain) => [domain, Object.keys(draftRegister?.[domain] ?? {}).length]),
  );

  res.json({
    domains,
    targets,
    reserved: reservedList,
    schema,
    register: draftRegister,
    claims,
    stats: {
      totalClaims: claims.length,
      domainCount: domains.length,
      reservedCount: reservedList.length,
      patternCount: (targets.patterns ?? []).length + (targets.custom ?? []).length,
      draftChanges: countDraftDiff(baselineRegister, draftRegister),
      perDomain,
    },
    integrations: {
      githubTokenConfigured: Boolean(process.env.GITHUB_TOKEN),
      cloudflareTokenConfigured: Boolean(process.env.CLOUDFLARE_API_TOKEN),
    },
  });
});

app.post("/api/validate", (req, res) => {
  const result = validateCandidateClaim(req.body, draftRegister);
  res.json(result);
});

app.post("/api/claims", (req, res) => {
  const result = validateCandidateClaim(req.body, draftRegister);
  if (!result.valid) {
    return res.status(400).json(result);
  }
  if (!draftRegister[result.domain]) {
    draftRegister[result.domain] = {};
  }
  draftRegister[result.domain][result.subdomain] = result.claim;

  return res.status(201).json({
    ...result,
    saved: true,
    draftChanges: countDraftDiff(baselineRegister, draftRegister),
  });
});

app.delete("/api/claims/:domain/:subdomain", (req, res) => {
  const domain = String(req.params.domain ?? "").toLowerCase();
  const subdomain = String(req.params.subdomain ?? "").toLowerCase();

  if (!domains.includes(domain)) {
    return res.status(400).json({ error: "Unsupported domain." });
  }
  if (!SUBDOMAIN_PATTERN.test(subdomain)) {
    return res.status(400).json({ error: "Invalid subdomain." });
  }
  if (!draftRegister?.[domain]?.[subdomain]) {
    return res.status(404).json({ error: `Claim ${subdomain}.${domain} not found.` });
  }

  delete draftRegister[domain][subdomain];
  return res.json({
    deleted: `${subdomain}.${domain}`,
    draftChanges: countDraftDiff(baselineRegister, draftRegister),
  });
});

app.post("/api/reset", (_req, res) => {
  baselineRegister = loadDiskRegister();
  draftRegister = cloneRegister(baselineRegister);
  res.json({ ok: true, totalClaims: flattenClaims(draftRegister).length });
});

app.post("/api/validate-registry", async (_req, res) => {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [path.join("scripts", "validate.mjs")], {
      cwd: rootDir,
      timeout: 15000,
    });
    const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
    const annotations = parseValidateAnnotations(combined);
    res.json({
      ok: true,
      exitCode: 0,
      output: combined,
      ...annotations,
    });
  } catch (err) {
    const combined = [err.stdout, err.stderr].filter(Boolean).join("\n").trim() || err.message;
    const annotations = parseValidateAnnotations(combined);
    res.json({
      ok: false,
      exitCode: typeof err.code === "number" ? err.code : 1,
      output: combined,
      ...annotations,
    });
  }
});

app.post("/api/sync-dns/preview", (req, res) => {
  const prune = Boolean(req.body?.prune);
  res.json(computeDnsSyncPreview(baselineRegister, draftRegister, prune));
});

app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/")) return next();
  res.sendFile(path.join(rootDir, "public", "index.html"));
});

app.use((err, _req, res, _next) => {
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON request body." });
  }
  console.error("[server] Error:", err);
  res.status(500).json({ error: "Internal server error." });
});

app.listen(PORT, HOST, () => {
  console.log(`OpenRepos Register listening on http://${HOST}:${PORT}`);
});
