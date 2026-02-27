#!/usr/bin/env node
/**
 * salesforce-local-mcp (extended)
 * - REST Data API tools
 * - Tooling API tools
 * - Salesforce CLI deploy/retrieve (allowlisted)
 *
 * Run example:
 *   set SF_ALIAS=faro-mcp
 *   node server.mjs
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import fs from "node:fs/promises";

const execFileAsync = promisify(execFile);

// -------------------- ENV --------------------
const ALIAS = process.env.SF_ALIAS || "faro-mcp";
const API_VERSION = process.env.SF_API_VERSION || "66.0";

// Windows default; you can override with env SF_BIN
const SF_BIN =
  process.env.SF_BIN ||
  "C:\\Program Files\\sf\\bin\\sf.cmd";

// How long to cache auth from `sf org display`
const AUTH_TTL_MS = Number(process.env.SF_AUTH_TTL_MS || 15 * 60 * 1000); // 15 min

// Query pagination safety (avoid huge merges)
const SOQL_MAX_PAGES = Number(process.env.SF_SOQL_MAX_PAGES || 10);
const SOQL_MAX_RECORDS = Number(process.env.SF_SOQL_MAX_RECORDS || 2000);

// Where to generate temp metadata for deploy (you can override)
const WORKDIR =
  process.env.SF_MCP_WORKDIR ||
  path.join(process.cwd(), ".sf-mcp-work");

// -------------------- AUTH CACHE --------------------
let authCache = /** @type {null | { accessToken: string, instanceUrl: string, expiresAt: number }} */ (null);

async function getSfAuth({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && authCache && authCache.expiresAt > now) {
    return { accessToken: authCache.accessToken, instanceUrl: authCache.instanceUrl };
  }

  // Prefer execFile args (no shell)
  const { stdout } = await execFileAsync(
    SF_BIN,
    ["org", "display", "--json", "--target-org", ALIAS],
    { windowsHide: true }
  );

  const data = JSON.parse(stdout);
  const accessToken = data?.result?.accessToken;
  const instanceUrl = data?.result?.instanceUrl;

  if (!accessToken || !instanceUrl) {
    throw new Error(`No pude obtener accessToken/instanceUrl desde sf (target-org '${ALIAS}'). ¿Ya hiciste login?`);
  }

  authCache = {
    accessToken,
    instanceUrl,
    expiresAt: now + AUTH_TTL_MS,
  };

  return { accessToken, instanceUrl };
}

// -------------------- HTTP HELPERS --------------------
async function rawSfFetch(fullUrl, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(fullUrl, {
    method,
    headers: {
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }

  return { res, json };
}

async function sfFetch(apiPath, { method = "GET", body } = {}) {
  // first attempt
  const { accessToken, instanceUrl } = await getSfAuth({ forceRefresh: false });
  const url = `${instanceUrl}${apiPath}`;

  const { res, json } = await rawSfFetch(url, {
    method,
    body,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
  });

  // PATCH sometimes returns 204 No Content
  if (res.status === 204) return { ok: true };

  // If token expired/invalid, refresh once and retry
  if (res.status === 401) {
    const refreshed = await getSfAuth({ forceRefresh: true });
    const retryUrl = `${refreshed.instanceUrl}${apiPath}`;
    const retry = await rawSfFetch(retryUrl, {
      method,
      body,
      headers: {
        Authorization: `Bearer ${refreshed.accessToken}`,
        "Content-Type": "application/json",
      },
    });

    if (retry.res.status === 204) return { ok: true };
    if (!retry.res.ok) {
      throw new Error(`Salesforce ${retry.res.status} ${retry.res.statusText}: ${JSON.stringify(retry.json)}`);
    }
    return retry.json;
  }

  if (!res.ok) {
    throw new Error(`Salesforce ${res.status} ${res.statusText}: ${JSON.stringify(json)}`);
  }

  return json;
}

function sfDataPath(p) {
  return `/services/data/v${API_VERSION}${p}`;
}

function sfToolingPath(p) {
  return `/services/data/v${API_VERSION}/tooling${p}`;
}

// -------------------- SOQL PAGINATION --------------------
async function sfQueryAll(soql) {
  let page = 0;
  let total = 0;
  let nextUrl = sfDataPath(`/query/?q=${encodeURIComponent(soql)}`);
  const allRecords = [];

  while (nextUrl && page < SOQL_MAX_PAGES && total < SOQL_MAX_RECORDS) {
    const data = await sfFetch(nextUrl);
    const records = data?.records || [];
    for (const r of records) {
      if (total >= SOQL_MAX_RECORDS) break;
      allRecords.push(r);
      total++;
    }
    nextUrl = data?.nextRecordsUrl || null;
    page++;
  }

  return {
    done: !nextUrl,
    fetchedPages: page,
    recordCount: total,
    nextRecordsUrl: nextUrl,
    records: allRecords,
  };
}

// -------------------- CLI HELPERS (ALLOWLIST) --------------------
async function ensureWorkdir() {
  await fs.mkdir(WORKDIR, { recursive: true });
}

async function runSfCli(args, { timeoutMs = 5 * 60 * 1000 } = {}) {
  // IMPORTANT: no shell, and allowlist handled by the tool wrappers
  const { stdout, stderr } = await execFileAsync(SF_BIN, args, {
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
  });

  return { stdout, stderr };
}

/**
 * Tool wrapper: `sf project deploy start`
 * Allowlist parameters only:
 * - --source-dir <dir>
 * - --metadata <string> (optional)
 * - --target-org <alias>
 * - --test-level <NoTestRun|RunLocalTests|RunAllTestsInOrg|RunSpecifiedTests>
 * - --tests <commaSeparated> (only if RunSpecifiedTests)
 * - --ignore-conflicts
 * - --dry-run
 * - --wait <minutes>
 */
async function sfProjectDeploy({
  sourceDir,
  metadata,
  testLevel,
  tests,
  ignoreConflicts,
  dryRun,
  waitMinutes,
}) {
  if (!sourceDir) throw new Error("sourceDir es requerido.");
  const resolved = path.isAbsolute(sourceDir) ? sourceDir : path.join(process.cwd(), sourceDir);

  const args = ["project", "deploy", "start", "--json", "--target-org", ALIAS, "--source-dir", resolved];

  if (metadata) args.push("--metadata", String(metadata));
  if (testLevel) args.push("--test-level", String(testLevel));
  if (tests) args.push("--tests", String(tests));
  if (ignoreConflicts) args.push("--ignore-conflicts");
  if (dryRun) args.push("--dry-run");
  if (waitMinutes != null) args.push("--wait", String(waitMinutes));

  const out = await runSfCli(args, { timeoutMs: 10 * 60 * 1000 });
  try {
    return JSON.parse(out.stdout);
  } catch {
    return { rawStdout: out.stdout, rawStderr: out.stderr };
  }
}

/**
 * Tool wrapper: `sf project retrieve start`
 * Allowlist:
 * - --source-dir <dir>
 * - --metadata <string>
 * - --target-org <alias>
 * - --wait <minutes>
 */
async function sfProjectRetrieve({ sourceDir, metadata, waitMinutes }) {
  const args = ["project", "retrieve", "start", "--json", "--target-org", ALIAS];

  if (sourceDir) {
    const resolved = path.isAbsolute(sourceDir) ? sourceDir : path.join(process.cwd(), sourceDir);
    args.push("--source-dir", resolved);
  }
  if (metadata) args.push("--metadata", String(metadata));
  if (waitMinutes != null) args.push("--wait", String(waitMinutes));

  const out = await runSfCli(args, { timeoutMs: 10 * 60 * 1000 });
  try {
    return JSON.parse(out.stdout);
  } catch {
    return { rawStdout: out.stdout, rawStderr: out.stderr };
  }
}

// -------------------- OPTIONAL: GENERATE SIMPLE METADATA --------------------
// NOTE: This is a minimal generator. Real-world apps/pages have more fields.
// You can still use it to bootstrap and then refine via retrieve/deploy.

async function writeFileEnsuringDir(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

function xmlEscape(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * Create a very basic Lightning App (CustomApplication) metadata file.
 * Deploy will create/update it.
 *
 * Output:
 *  force-app/main/default/applications/<DeveloperName>.app-meta.xml
 */
async function generateCustomApplication({
  developerName,
  label,
  navType = "Standard", // Standard, Console, etc (Salesforce expects certain values)
}) {
  if (!developerName) throw new Error("developerName requerido.");
  if (!label) throw new Error("label requerido.");

  await ensureWorkdir();
  const base = path.join(WORKDIR, "force-app", "main", "default", "applications");
  const filePath = path.join(base, `${developerName}.app-meta.xml`);

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<CustomApplication xmlns="http://soap.sforce.com/2006/04/metadata">
  <label>${xmlEscape(label)}</label>
  <navType>${xmlEscape(navType)}</navType>
  <uiType>Lightning</uiType>
  <isNavAutoTempTabsDisabled>false</isNavAutoTempTabsDisabled>
</CustomApplication>
`;

  await writeFileEnsuringDir(filePath, xml);

  // Also create a minimal sfdx-project.json if not present in WORKDIR
  const proj = path.join(WORKDIR, "sfdx-project.json");
  try {
    await fs.access(proj);
  } catch {
    const projJson = {
      packageDirectories: [{ path: "force-app", default: true }],
      namespace: "",
      sfdcLoginUrl: "https://login.salesforce.com",
      sourceApiVersion: API_VERSION,
    };
    await writeFileEnsuringDir(proj, JSON.stringify(projJson, null, 2));
  }

  return { workdir: WORKDIR, filePath };
}

// -------------------- MCP TOOLS --------------------
const tools = [
  // ---- REST DATA API ----
  {
    name: "sf_limits",
    description: "Muestra límites de la org (API limits, etc.)",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "sf_list_sobjects",
    description: "Listar sObjects disponibles (REST Data API)",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "sf_describe_sobject",
    description: "Describe un sObject (campos, permisos, etc.)",
    inputSchema: {
      type: "object",
      properties: { objectName: { type: "string" } },
      required: ["objectName"],
      additionalProperties: false,
    },
  },
  {
    name: "sf_query",
    description: "Ejecuta una consulta SOQL y pagina automáticamente (hasta límites configurados)",
    inputSchema: {
      type: "object",
      properties: { soql: { type: "string" } },
      required: ["soql"],
      additionalProperties: false,
    },
  },
  {
    name: "sf_query_next",
    description: "Trae la siguiente página usando nextRecordsUrl (cuando sf_query indica nextRecordsUrl)",
    inputSchema: {
      type: "object",
      properties: { nextRecordsUrl: { type: "string" } },
      required: ["nextRecordsUrl"],
      additionalProperties: false,
    },
  },
  {
    name: "sf_create_record",
    description: "Crea un registro en un sObject",
    inputSchema: {
      type: "object",
      properties: {
        objectName: { type: "string" },
        fields: { type: "object" },
      },
      required: ["objectName", "fields"],
      additionalProperties: false,
    },
  },
  {
    name: "sf_update_record",
    description: "Actualiza un registro por Id",
    inputSchema: {
      type: "object",
      properties: {
        objectName: { type: "string" },
        recordId: { type: "string" },
        fields: { type: "object" },
      },
      required: ["objectName", "recordId", "fields"],
      additionalProperties: false,
    },
  },

  // ---- TOOLING API ----
  {
    name: "sf_tooling_query",
    description: "Ejecuta una consulta SOQL en Tooling API",
    inputSchema: {
      type: "object",
      properties: { soql: { type: "string" } },
      required: ["soql"],
      additionalProperties: false,
    },
  },
  {
    name: "sf_tooling_create",
    description: "Crea un registro en un sObject de Tooling API (ej: ApexClass, LightningComponentBundle, etc.)",
    inputSchema: {
      type: "object",
      properties: {
        toolingType: { type: "string" },
        fields: { type: "object" },
      },
      required: ["toolingType", "fields"],
      additionalProperties: false,
    },
  },
  {
    name: "sf_tooling_update",
    description: "Actualiza un registro en Tooling API por Id",
    inputSchema: {
      type: "object",
      properties: {
        toolingType: { type: "string" },
        recordId: { type: "string" },
        fields: { type: "object" },
      },
      required: ["toolingType", "recordId", "fields"],
      additionalProperties: false,
    },
  },
  {
    name: "sf_tooling_execute_anonymous",
    description: "Ejecuta Apex anónimo (Tooling API). Útil para tareas admin/dev automatizadas.",
    inputSchema: {
      type: "object",
      properties: { apex: { type: "string" } },
      required: ["apex"],
      additionalProperties: false,
    },
  },

  // ---- SALESFORCE CLI DEPLOY/RETRIEVE (ALLOWLIST) ----
  {
    name: "sf_cli_project_deploy",
    description: "Deploy metadata/source con Salesforce CLI (allowlist). Recomendado para crear apps/pages/components.",
    inputSchema: {
      type: "object",
      properties: {
        sourceDir: { type: "string" },
        metadata: { type: "string" },
        testLevel: { type: "string", enum: ["NoTestRun", "RunLocalTests", "RunAllTestsInOrg", "RunSpecifiedTests"] },
        tests: { type: "string" },
        ignoreConflicts: { type: "boolean" },
        dryRun: { type: "boolean" },
        waitMinutes: { type: "number" },
      },
      required: ["sourceDir"],
      additionalProperties: false,
    },
  },
  {
    name: "sf_cli_project_retrieve",
    description: "Retrieve metadata/source con Salesforce CLI (allowlist).",
    inputSchema: {
      type: "object",
      properties: {
        sourceDir: { type: "string" },
        metadata: { type: "string" },
        waitMinutes: { type: "number" },
      },
      additionalProperties: false,
    },
  },

  // ---- BOOTSTRAP METADATA (VERY BASIC) ----
  {
    name: "sf_generate_lightning_app_basic",
    description: "Genera metadata básica de una Lightning App (CustomApplication) en un workdir local para luego deploy.",
    inputSchema: {
      type: "object",
      properties: {
        developerName: { type: "string" },
        label: { type: "string" },
        navType: { type: "string" },
      },
      required: ["developerName", "label"],
      additionalProperties: false,
    },
  },
];

const server = new Server(
  { name: "salesforce-local-mcp", version: "0.3.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;

  try {
    // ---------------- REST DATA API ----------------
    if (name === "sf_limits") {
      const data = await sfFetch(sfDataPath("/limits/"));
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }

    if (name === "sf_list_sobjects") {
      const data = await sfFetch(sfDataPath("/sobjects/"));
      const minimal = (data?.sobjects || []).map((o) => ({
        name: o.name,
        label: o.label,
        custom: o.custom,
        queryable: o.queryable,
        createable: o.createable,
        updateable: o.updateable,
        deletable: o.deletable,
      }));
      return { content: [{ type: "text", text: JSON.stringify(minimal, null, 2) }] };
    }

    if (name === "sf_describe_sobject") {
      const objectName = args?.objectName;
      const data = await sfFetch(
        sfDataPath(`/sobjects/${encodeURIComponent(objectName)}/describe/`)
      );
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }

    if (name === "sf_query") {
      const soql = args?.soql;
      const data = await sfQueryAll(soql);
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }

    if (name === "sf_query_next") {
      const nextRecordsUrl = args?.nextRecordsUrl;
      const data = await sfFetch(nextRecordsUrl);
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }

    if (name === "sf_create_record") {
      const objectName = args?.objectName;
      const fields = args?.fields || {};
      const data = await sfFetch(
        sfDataPath(`/sobjects/${encodeURIComponent(objectName)}/`),
        { method: "POST", body: fields }
      );
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }

    if (name === "sf_update_record") {
      const objectName = args?.objectName;
      const recordId = args?.recordId;
      const fields = args?.fields || {};
      await sfFetch(
        sfDataPath(`/sobjects/${encodeURIComponent(objectName)}/${encodeURIComponent(recordId)}`),
        { method: "PATCH", body: fields }
      );
      return { content: [{ type: "text", text: `OK updated ${objectName} ${recordId}` }] };
    }

    // ---------------- TOOLING API ----------------
    if (name === "sf_tooling_query") {
      const soql = args?.soql;
      const data = await sfFetch(
        sfToolingPath(`/query/?q=${encodeURIComponent(soql)}`)
      );
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }

    if (name === "sf_tooling_create") {
      const toolingType = args?.toolingType;
      const fields = args?.fields || {};
      const data = await sfFetch(
        sfToolingPath(`/sobjects/${encodeURIComponent(toolingType)}/`),
        { method: "POST", body: fields }
      );
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }

    if (name === "sf_tooling_update") {
      const toolingType = args?.toolingType;
      const recordId = args?.recordId;
      const fields = args?.fields || {};
      const data = await sfFetch(
        sfToolingPath(`/sobjects/${encodeURIComponent(toolingType)}/${encodeURIComponent(recordId)}`),
        { method: "PATCH", body: fields }
      );
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }

    if (name === "sf_tooling_execute_anonymous") {
      const apex = args?.apex;
      // Tooling endpoint: /tooling/executeAnonymous/?anonymousBody=...
      const data = await sfFetch(
        sfToolingPath(`/executeAnonymous/?anonymousBody=${encodeURIComponent(apex)}`)
      );
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }

    // ---------------- CLI DEPLOY/RETRIEVE ----------------
    if (name === "sf_cli_project_deploy") {
      const data = await sfProjectDeploy({
        sourceDir: args?.sourceDir,
        metadata: args?.metadata,
        testLevel: args?.testLevel,
        tests: args?.tests,
        ignoreConflicts: Boolean(args?.ignoreConflicts),
        dryRun: Boolean(args?.dryRun),
        waitMinutes: args?.waitMinutes,
      });
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }

    if (name === "sf_cli_project_retrieve") {
      const data = await sfProjectRetrieve({
        sourceDir: args?.sourceDir,
        metadata: args?.metadata,
        waitMinutes: args?.waitMinutes,
      });
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }

    // ---------------- BOOTSTRAP METADATA ----------------
    if (name === "sf_generate_lightning_app_basic") {
      const data = await generateCustomApplication({
        developerName: args?.developerName,
        label: args?.label,
        navType: args?.navType || "Standard",
      });
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }

    throw new Error(`Tool desconocida: ${name}`);
  } catch (err) {
    return {
      content: [{ type: "text", text: `ERROR: ${err?.message || String(err)}` }],
      isError: true,
    };
  }
});

// -------------------- START --------------------
const transport = new StdioServerTransport();
await server.connect(transport);