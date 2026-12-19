import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { deriveAccountUsageKey, parseAgyCredential, syncAgySettingsGcp } from "../lib/accounts/token.js";
import { createVaultCipher } from "../lib/accounts/vault.js";
import { fetchQuotaViaAgyCli, normalizePlanLabel, parseAgyUsageJson, parseQuotaSummaryApi, resolvePlanFromCodeAssist, summaryFromQuotas } from "../lib/accounts/quota.js";
import { createAccountService } from "../lib/accounts/service.js";
import { createAgySessionIpc } from "../lib/accounts/session-ipc.js";
import { formatGroupLabel, renderAccountsMarkdown, renderAccountsTable } from "../lib/accounts/render.js";
import { buildResumeArgs, extractInitialConversationId } from "../bin/ai-battery-agy-supervisor.js";
import { clearLinuxKeyringCache, deleteKeyring, diagnoseKeyring, readKeyring, writeKeyring } from "../lib/platforms/keyring.js";
import { resolveSessionBusAddress } from "../lib/platforms/linux-dbus-secrets.js";

const CLI = fileURLToPath(new URL("../bin/ai-battery.js", import.meta.url));
const SUPERVISOR = fileURLToPath(new URL("../bin/ai-battery-agy-supervisor.js", import.meta.url));

function makeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

function makeCredential({
  email = "alpha@example.com",
  sub = "sub-alpha",
  refreshToken = "rt-alpha",
  accessToken = "at-alpha",
  authMethod = "consumer",
  projectId = "",
  region = "",
  userTier = "g1-pro-tier"
} = {}) {
  return JSON.stringify({
    token: {
      access_token: accessToken,
      token_type: "Bearer",
      refresh_token: refreshToken,
      expiry: "2099-01-01T00:00:00Z"
    },
    auth_method: authMethod,
    id_token: makeJwt({ email, sub, email_verified: true }),
    ...(projectId ? { project_id: projectId } : {}),
    ...(region ? { region } : {}),
    ...(userTier ? { user_tier: userTier } : {})
  });
}

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-acct-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "state");
  const dataDir = path.join(root, "data");
  const tokenFile = path.join(root, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  const installFile = path.join(root, ".gemini", "antigravity-cli", "installation_id");
  const settingsFile = path.join(root, ".gemini", "antigravity-cli", "settings.json");

  let keyringValue = null;
  const keyringAdapter = {
    available: () => true,
    read: () => (keyringValue !== null
      ? { ok: true, notFound: false, value: keyringValue, error: null }
      : { ok: false, notFound: true, value: null, error: null }),
    write: (secret) => { keyringValue = secret; return { ok: true, error: null }; },
    delete: () => { keyringValue = null; return { ok: true, notFound: false, error: null }; },
    getValue: () => keyringValue
  };

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    AI_BATTERY_STATE_DIR: stateDir,
    AI_BATTERY_DATA_DIR: dataDir,
    AI_BATTERY_ACCOUNT_STORAGE: "file",
    AI_BATTERY_DISABLE_PLAN_FETCH: "1",
    AI_BATTERY_NO_UPDATE_CHECK: "1",
    AI_BATTERY_COLUMNS: "120"
  };

  const writeToken = (raw) => {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, raw, { mode: 0o600 });
    keyringValue = raw;
  };

  const runCli = (args, input = undefined, extraEnv = {}) => spawnSync(process.execPath, [CLI, ...args], {
    env: { ...env, ...extraEnv },
    input: input === undefined ? undefined : (typeof input === "string" ? input : JSON.stringify(input)),
    encoding: "utf8",
    timeout: 10000
  });

  return {
    root,
    stateDir,
    dataDir,
    tokenFile,
    installFile,
    settingsFile,
    keyringAdapter,
    env,
    writeToken,
    runCli
  };
}

test("token parser extracts OIDC claims, scopes GCP accounts, and syncs settings.json", (t) => {
  const f = makeFixture(t);
  const consumer = parseAgyCredential(makeCredential({ email: "user@example.com", sub: "u1", userTier: "g1-ultra-tier" }));
  assert.equal(consumer.email, "user@example.com");
  assert.equal(consumer.sub, "u1");
  assert.equal(consumer.plan, "Ultra");

  const gcp = parseAgyCredential(makeCredential({
    email: "user@example.com",
    sub: "u1",
    authMethod: "gcp",
    projectId: "my-gcp-proj",
    region: "us",
    userTier: ""
  }));
  assert.notEqual(gcp.id, consumer.id);
  assert.equal(gcp.plan, "PayGo");

  fs.mkdirSync(path.dirname(f.settingsFile), { recursive: true });
  fs.writeFileSync(f.settingsFile, JSON.stringify({ statusLine: { type: "command", command: "keep-me" } }, null, 2));
  syncAgySettingsGcp(f.settingsFile, { authMethod: "gcp", projectId: "my-gcp-proj", region: "us" });
  const afterGcp = JSON.parse(fs.readFileSync(f.settingsFile, "utf8"));
  assert.deepEqual(afterGcp.gcp, { project: "my-gcp-proj", location: "us" });
  assert.equal(afterGcp.statusLine.command, "keep-me");

  syncAgySettingsGcp(f.settingsFile, { authMethod: "consumer" });
  const afterConsumer = JSON.parse(fs.readFileSync(f.settingsFile, "utf8"));
  assert.equal(Object.hasOwn(afterConsumer, "gcp"), false);
  assert.equal(afterConsumer.statusLine.command, "keep-me");
});

test("vault AES-256-GCM cipher encrypts and decrypts snapshots with key file isolation", (t) => {
  const f = makeFixture(t);
  const cipher = createVaultCipher(path.join(f.dataDir, "encryption.key"));
  const plain = Buffer.from(makeCredential(), "utf8");
  const sealed = cipher.encrypt(plain);
  assert.ok(sealed.toString("utf8").startsWith("ai-battery-vault:v1:"));
  assert.equal(sealed.toString("utf8").includes("rt-alpha"), false);
  assert.deepEqual(cipher.decrypt(sealed), plain);
});

test("resolvePlanFromCodeAssist maps paidTier and currentTier labels accurately", () => {
  assert.equal(resolvePlanFromCodeAssist({ paidTier: { id: "g1-plus-tier", name: "Antigravity Starter Quota" }, currentTier: { id: "free-tier" } }), "Plus");
  assert.equal(resolvePlanFromCodeAssist({ paidTier: { id: "g1-pro-tier", name: "Google AI Pro" }, currentTier: { id: "free-tier" } }), "Pro");
  assert.equal(resolvePlanFromCodeAssist({ paidTier: { id: "g1-ultra-tier" } }), "Ultra");
  assert.equal(resolvePlanFromCodeAssist({ currentTier: { id: "free-tier" } }), "Free");
  assert.equal(resolvePlanFromCodeAssist({ currentTier: { id: "free-tier" } }, { authMethod: "gcp", projectId: "p1" }), "PayGo");
  assert.equal(normalizePlanLabel("Antigravity Starter Quota"), "Plus");
  assert.equal(normalizePlanLabel("Google AI Plus"), "Plus");
  assert.equal(normalizePlanLabel("g1-plus-tier"), "Plus");
  assert.equal(parseAgyCredential(makeCredential({ userTier: "g1-plus-tier" })).plan, "Plus");
  assert.equal(formatGroupLabel("Gemini Models"), "Gemini");
  assert.equal(formatGroupLabel("Claude and GPT models"), "Claude and GPT");
  const zeroSummary = parseQuotaSummaryApi({
    groups: [
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-weekly", window: "weekly", resetTime: "2099-12-08T08:52:31Z" },
          { bucketId: "3p-5h", window: "5h", remainingFraction: 1 }
        ]
      }
    ]
  });
  assert.equal(zeroSummary.weekly.remainingPercent, 0);
  assert.equal(zeroSummary.fiveHour.remainingPercent, 100);

  const mixedSummary = parseQuotaSummaryApi({
    groups: [
      {
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.98, resetTime: "2099-12-05T20:48:00Z" },
          { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.73, resetTime: "2099-12-12T09:32:00Z" }
        ]
      },
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-5h", window: "5h", remainingFraction: 1 },
          { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.50, resetTime: "2099-12-12T10:41:00Z" }
        ]
      }
    ]
  }, { plan: "Antigravity Starter Quota" });
  assert.equal(mixedSummary.plan, "Plus");
  assert.equal(mixedSummary.fiveHour.remainingPercent, 98);
  assert.equal(mixedSummary.fiveHour.group, "Gemini Models");
  assert.equal(mixedSummary.weekly.remainingPercent, 73);
  assert.equal(mixedSummary.weekly.group, "Gemini Models");
  assert.equal(mixedSummary.groups.length, 2);

  const fromQuotas = summaryFromQuotas([
    { id: "3p-5h", remainingPercent: 40, windowMinutes: 300, resetsAt: "2099-12-05T20:00:00Z" },
    { id: "3p-weekly", remainingPercent: 50, windowMinutes: 10080, resetsAt: "2099-12-12T10:00:00Z" },
    { id: "gemini-5h", remainingPercent: 98, windowMinutes: 300, resetsAt: "2099-12-05T20:48:00Z" },
    { id: "gemini-weekly", remainingPercent: 73, windowMinutes: 10080, resetsAt: "2099-12-12T09:32:00Z" }
  ]);
  assert.equal(fromQuotas.fiveHour.remainingPercent, 98);
  assert.equal(fromQuotas.fiveHour.group, "Gemini Models");
  assert.equal(fromQuotas.weekly.remainingPercent, 73);
  assert.equal(fromQuotas.weekly.group, "Gemini Models");
  assert.equal(fromQuotas.groups.length, 2);
});

test("parseAgyUsageJson parses official agy usage --json groups and uses Gemini as representative summary", () => {
  const sample = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.11, reset_time: "2099-12-08T08:52:31Z" },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.99, reset_time: "2099-12-04T07:36:20Z" }
            ]
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 0.85, reset_time: "2099-12-08T08:52:31Z" },
              { id: "3p-5h", window: "5h", remaining_fraction: 0.60, reset_time: "2099-12-04T07:36:20Z" }
            ]
          }
        ]
      }
    }
  });
  const parsed = parseAgyUsageJson(sample, Date.parse("2026-12-04T03:00:00Z"));
  assert.equal(parsed.fiveHour.remainingPercent, 99);
  assert.equal(parsed.fiveHour.group, "Gemini Models");
  assert.equal(parsed.weekly.remainingPercent, 11);
  assert.equal(parsed.weekly.group, "Gemini Models");
  assert.equal(parsed.groups.length, 2);
  const thirdParty = parsed.groups.find(g => g.name === "Claude and GPT models");
  assert.equal(thirdParty.buckets.find(b => b.window === "5h").remainingPercent, 60);
  assert.equal(thirdParty.buckets.find(b => b.window === "weekly").remainingPercent, 85);
});

test("account service supports add, multi-account quota tracking, best/next/- switch, installation_id, and HUD summary", (t) => {
  const f = makeFixture(t);
  const origInstallId = "11111111-2222-4333-8444-555555555555";
  fs.mkdirSync(path.dirname(f.installFile), { recursive: true });
  fs.writeFileSync(f.installFile, origInstallId);

  const service = createAccountService({
    homePath: (...parts) => path.join(f.root, ...parts),
    stateDir: () => f.stateDir,
    dataDir: () => f.dataDir,
    env: f.env,
    keyringAdapter: f.keyringAdapter
  });

  // Add account 1 (main)
  const credA = makeCredential({ email: "main@example.com", sub: "sub-main", refreshToken: "rt-main", userTier: "g1-pro-tier" });
  f.writeToken(credA);
  const addedA = service.addCurrentAccount({ alias: "main" });
  assert.equal(addedA.ok, true);
  assert.equal(addedA.account.alias, "main");

  // Seed low quota for main
  service.getQuotaStore().put(addedA.account.id, {
    fiveHour: { remainingPercent: 10, resetsAt: "2099-01-01T05:00:00Z", group: "Gemini Models" },
    weekly: { remainingPercent: 15, resetsAt: "2099-01-07T00:00:00Z", group: "Gemini Models" },
    groups: [],
    quotas: [{ id: "gemini-5h", remainingPercent: 10, usedPercent: 90, windowMinutes: 300, resetsAt: "2099-01-01T05:00:00Z" }],
    plan: "Pro",
    updatedAt: new Date().toISOString()
  });

  // Add account 2 (sub1) with high quota
  const credB = makeCredential({ email: "sub1@example.com", sub: "sub-sub1", refreshToken: "rt-sub1", userTier: "g1-ultra-tier" });
  f.writeToken(credB);
  const addedB = service.addCurrentAccount({ alias: "sub1" });
  service.getQuotaStore().put(addedB.account.id, {
    fiveHour: { remainingPercent: 95, resetsAt: "2099-01-01T06:00:00Z", group: "Gemini Models" },
    weekly: { remainingPercent: 90, resetsAt: "2099-01-07T00:00:00Z", group: "Gemini Models" },
    groups: [],
    quotas: [{ id: "gemini-5h", remainingPercent: 95, usedPercent: 5, windowMinutes: 300, resetsAt: "2099-01-01T06:00:00Z" }],
    plan: "Ultra",
    updatedAt: new Date().toISOString()
  });

  // Switch back to main, then test `best`
  service.switchAccount("main", { reload: false });
  assert.equal(fs.readFileSync(f.installFile, "utf8"), origInstallId);

  const listing = service.listAccounts();
  assert.equal(listing.accounts.length, 2);
  assert.equal(listing.accounts[0].alias, "main");
  assert.equal(listing.accounts[0].active, true);
  assert.equal(listing.accounts[1].alias, "sub1");
  assert.equal(listing.accounts[1].recommended, true);

  const table = renderAccountsTable(listing.accounts, { color: false, width: 110, language: "ko" });
  assert.match(table, /main/);
  assert.match(table, /sub1/);
  assert.match(table, /95%/);
  assert.doesNotMatch(table, /★/);

  // Reorder accounts and verify persisted order
  const moved = service.moveAccount("sub1", "up");
  assert.equal(moved.changed, true);
  assert.equal(moved.accounts[0].alias, "sub1");
  assert.equal(moved.accounts[1].alias, "main");
  service.moveAccount("main", "1");
  assert.equal(service.listAccounts().accounts[0].alias, "main");

  // Switch to `best` -> picks sub1, updates keyring + file mirror + distinct installation_id
  const swBest = service.switchAccount("best", { reload: false });
  assert.equal(swBest.account.alias, "sub1");
  assert.equal(parseAgyCredential(f.keyringAdapter.getValue()).email, "sub1@example.com");
  assert.equal(parseAgyCredential(fs.readFileSync(f.tokenFile, "utf8")).email, "sub1@example.com");
  const sub1InstallId = fs.readFileSync(f.installFile, "utf8");
  assert.notEqual(sub1InstallId, origInstallId);

  // Switch `-` -> returns to main and restores original installation_id
  const swPrev = service.switchAccount("-", { reload: false });
  assert.equal(swPrev.account.alias, "main");
  assert.equal(fs.readFileSync(f.installFile, "utf8"), origInstallId);

  // HUD summary exposes clean metadata
  const hud = service.getHudAccountsSummary({ provider: "antigravity" });
  assert.equal(hud.supported, true);
  assert.equal(hud.activeAlias, "main");
  assert.equal(hud.count, 2);
  assert.equal(hud.items.length, 2);
});

test("statusLine quota updates attribute to matching account by reset timestamp and never clobber another account", (t) => {
  const f = makeFixture(t);
  const service = createAccountService({
    homePath: (...parts) => path.join(f.root, ...parts),
    stateDir: () => f.stateDir,
    dataDir: () => f.dataDir,
    env: f.env,
    keyringAdapter: f.keyringAdapter
  });
  f.writeToken(makeCredential({ email: "a@example.com", sub: "sub-a", refreshToken: "rt-a" }));
  const accA = service.addCurrentAccount({ alias: "accA" }).account;
  service.getQuotaStore().put(accA.id, {
    fiveHour: { remainingPercent: 75, resetsAt: "2099-12-04T07:36:20Z", group: "Gemini Models" },
    weekly: { remainingPercent: 5, resetsAt: "2099-12-08T08:52:31Z", group: "Gemini Models" },
    groups: [], quotas: [], plan: "Pro", updatedAt: new Date().toISOString()
  });
  f.writeToken(makeCredential({ email: "b@example.com", sub: "sub-b", refreshToken: "rt-b" }));
  const accB = service.addCurrentAccount({ alias: "accB" }).account;
  service.getQuotaStore().put(accB.id, {
    fiveHour: { remainingPercent: 100, resetsAt: "2099-12-04T08:30:00Z", group: "Gemini Models" },
    weekly: { remainingPercent: 25, resetsAt: "2099-12-08T06:26:44Z", group: "Gemini Models" },
    groups: [], quotas: [], plan: "Pro", updatedAt: new Date().toISOString()
  });

  // Live disk token is accB, but an already-running agy session for accA reports accA's draining quota.
  const target = service.recordActiveStatuslineQuota({
    quotas: [
      { id: "gemini-5h", remainingPercent: 70, windowMinutes: 300, resetsAt: "2099-12-04T07:36:20Z" },
      { id: "gemini-weekly", remainingPercent: 4, windowMinutes: 10080, resetsAt: "2099-12-08T08:52:31Z" }
    ]
  });
  assert.equal(target, accA.id);
  assert.equal(service.getQuotaStore().get(accA.id).fiveHour.remainingPercent, 70);
  assert.equal(service.getQuotaStore().get(accB.id).fiveHour.remainingPercent, 100);
  assert.equal(service.getQuotaStore().get(accB.id).weekly.remainingPercent, 25);
});

test("0-PTY agy supervisor automatically respawns with --resume on switch request", (t) => {
  const f = makeFixture(t);
  assert.deepEqual(
    buildResumeArgs(["--dangerously-skip-permissions", "-c", "--model", "gemini"], "conv-abc"),
    ["--dangerously-skip-permissions", "--model", "gemini", "--resume", "conv-abc"]
  );

  // Create a fake agy script: run 1 records a switch request + exits via SIGTERM; run 2 verifies --resume flag.
  const runsFile = path.join(f.root, "runs.json");
  const fakeAgy = path.join(f.root, "fake-agy.mjs");
  fs.writeFileSync(fakeAgy, `
import fs from "node:fs";
import path from "node:path";
import { createAgySessionIpc } from ${JSON.stringify(fileURLToPath(new URL("../lib/accounts/session-ipc.js", import.meta.url)))};

const runsFile = ${JSON.stringify(runsFile)};
const runs = fs.existsSync(runsFile) ? JSON.parse(fs.readFileSync(runsFile, "utf8")) : [];
runs.push(process.argv.slice(2));
fs.writeFileSync(runsFile, JSON.stringify(runs));

const sessionId = process.env.AI_BATTERY_AGY_SESSION;
if (runs.length === 1 && sessionId) {
  const ipc = createAgySessionIpc(path.join(process.env.AI_BATTERY_STATE_DIR, "agy-sessions"));
  ipc.triggerReload({ sessionId, accountId: "acct_next", alias: "sub1", conversationId: "conv-42", signalNow: false });
  process.exit(0);
}
process.exit(0);
`, "utf8");

  const res = spawnSync(process.execPath, [SUPERVISOR, "--", fakeAgy, "--dangerously-skip-permissions"], {
    env: f.env,
    encoding: "utf8",
    timeout: 10000
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const runs = JSON.parse(fs.readFileSync(runsFile, "utf8"));
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0], ["--dangerously-skip-permissions"]);
  assert.deepEqual(runs[1], ["--dangerously-skip-permissions", "--resume", "conv-42"]);
});

test("CLI account commands, setup/reset, and JSON HUD accounts integration work end-to-end", (t) => {
  const f = makeFixture(t);
  const setup = f.runCli(["setup", "gemini", "--json"]);
  assert.equal(setup.status, 0, setup.stderr + setup.stdout);

  f.writeToken(makeCredential({ email: "one@example.com", sub: "sub-1", refreshToken: "rt-1" }));
  const add1 = f.runCli(["acc", "add", "one", "--json"]);
  assert.equal(add1.status, 0, add1.stderr + add1.stdout);
  assert.equal(JSON.parse(add1.stdout).account.alias, "one");

  f.writeToken(makeCredential({ email: "two@example.com", sub: "sub-2", refreshToken: "rt-2" }));
  const add2 = f.runCli(["account", "add", "two", "--json"]);
  assert.equal(add2.status, 0, add2.stderr + add2.stdout);

  const ls = f.runCli(["acc", "ls", "--json"]);
  assert.equal(ls.status, 0, ls.stderr + ls.stdout);
  assert.equal(JSON.parse(ls.stdout).accounts.length, 2);

  const sw = f.runCli(["acc", "use", "one", "--no-reload", "--json"]);
  assert.equal(sw.status, 0, sw.stderr + sw.stdout);
  assert.equal(JSON.parse(sw.stdout).account.alias, "one");

  const cleared = f.runCli(["acc", "rename", "one", "--clear", "--json"]);
  assert.equal(cleared.status, 0, cleared.stderr + cleared.stdout);
  assert.equal(JSON.parse(cleared.stdout).alias, "");
  const restored = f.runCli(["acc", "rename", "1", "one", "--json"]);
  assert.equal(restored.status, 0, restored.stderr + restored.stdout);
  assert.equal(JSON.parse(restored.stdout).alias, "one");

  // Capture statusline and verify ai-battery --json includes accounts metadata for HUD.
  const cap = f.runCli(["capture-antigravity", "--silent"], {
    session_id: "s1",
    model: { id: "gemini-pro" },
    quota: { "gemini-5h": { remaining_fraction: 0.72, reset_in_seconds: 3600 } }
  });
  assert.equal(cap.status, 0, cap.stderr);
  const jsonOut = f.runCli(["--provider", "gemini", "--json"]);
  assert.equal(jsonOut.status, 0, jsonOut.stderr);
  const agyRow = JSON.parse(jsonOut.stdout).results[0];
  assert.equal(agyRow.accounts.supported, true);
  assert.equal(agyRow.accounts.activeAlias, "one");
  assert.equal(agyRow.accounts.count, 2);

  // Reset gemini cleanly removes managed statusLine.
  const reset = f.runCli(["reset", "gemini", "--json"]);
  assert.equal(reset.status, 0, reset.stderr + reset.stdout);

  // Render markdown sanity check
  assert.match(renderAccountsMarkdown([], { language: "en" }), /No accounts registered/);
});

test("multi-account antigravity isolates canonical cache from untagged legacy caches and exiting previous-account statuslines", (t) => {
  const f = makeFixture(t);
  const sharedUsageDir = path.join(f.root, "shared-usage");
  fs.mkdirSync(sharedUsageDir, { recursive: true });
  const extraEnv = { AI_BATTERY_SHARED_USAGE_STATE_DIR: sharedUsageDir };

  f.writeToken(makeCredential({ email: "one@example.com", sub: "sub-1", refreshToken: "rt-1" }));
  assert.equal(f.runCli(["acc", "add", "one", "--json"], undefined, extraEnv).status, 0);
  // Capture Account 1 quota: 51% 5h, 0% weekly
  assert.equal(f.runCli(["capture-antigravity", "--silent"], {
    session_id: "s-one",
    model: { id: "gemini-pro" },
    quota: {
      "gemini-5h": { remaining_fraction: 0.51, reset_in_seconds: 7200 },
      "gemini-weekly": { remaining_fraction: 0.0, reset_in_seconds: 300000 }
    }
  }, extraEnv).status, 0);

  f.writeToken(makeCredential({ email: "two@example.com", sub: "sub-2", refreshToken: "rt-2" }));
  assert.equal(f.runCli(["acc", "add", "two", "--json"], undefined, extraEnv).status, 0);
  // Capture Account 2 quota: 98% 5h, 24% weekly (distinct reset windows)
  assert.equal(f.runCli(["capture-antigravity", "--silent"], {
    session_id: "s-two",
    model: { id: "gemini-pro" },
    quota: {
      "gemini-5h": { remaining_fraction: 0.98, reset_in_seconds: 17000 },
      "gemini-weekly": { remaining_fraction: 0.24, reset_in_seconds: 280000 }
    }
  }, extraEnv).status, 0);

  // Simulate an untagged legacy Windows agy writing Account 1's 0% weekly into shared legacy files.
  const futureTs = new Date(Date.now() + 60000).toISOString();
  const legacyPayload = {
    provider: "antigravity",
    version: 1,
    timestamp: futureTs,
    quotaObservedAt: futureTs,
    model: "gemini-pro",
    quotas: [
      { id: "gemini-5h", remainingPercent: 51, usedPercent: 49, windowMinutes: 300, resetsAt: new Date(Date.now() + 7200 * 1000).toISOString(), resetPassed: false },
      { id: "gemini-weekly", remainingPercent: 0, usedPercent: 100, windowMinutes: 10080, resetsAt: new Date(Date.now() + 300000 * 1000).toISOString(), resetPassed: false }
    ]
  };
  fs.writeFileSync(path.join(sharedUsageDir, "antigravity-account-usage.json"), JSON.stringify(legacyPayload));
  fs.writeFileSync(path.join(sharedUsageDir, "antigravity-statusline.json"), JSON.stringify(legacyPayload));

  // Simulate a dying Account 1 agy firing one last statusLine right after switching to Account 2.
  assert.equal(f.runCli(["capture-antigravity", "--silent"], {
    session_id: "s-one",
    model: { id: "gemini-pro" },
    quota: {
      "gemini-5h": { remaining_fraction: 0.50, reset_in_seconds: 7200 },
      "gemini-weekly": { remaining_fraction: 0.0, reset_in_seconds: 300000 }
    }
  }, extraEnv).status, 0);

  // Account 2 must still read 98% 5h / 24% weekly cleanly — never 0% from Account 1 or legacy files!
  const jsonOut = f.runCli(["--provider", "gemini", "--json"], undefined, extraEnv);
  assert.equal(jsonOut.status, 0, jsonOut.stderr);
  const agyRow = JSON.parse(jsonOut.stdout).results[0];
  assert.equal(agyRow.primary.remainingPercent, 98);
  assert.equal(agyRow.secondary.remainingPercent, 24);
  const accTwo = agyRow.accounts.items.find(item => item.alias === "two");
  const accOne = agyRow.accounts.items.find(item => item.alias === "one");
  assert.equal(accTwo.fiveHour.remainingPercent, 98);
  assert.equal(accTwo.weekly.remainingPercent, 24);
  assert.equal(accOne.fiveHour.remainingPercent, 50);
  assert.equal(accOne.weekly.remainingPercent, 0);
});

test("acc remove purges target snapshots, matching backups, caches, and empty vault while preserving live login", (t) => {
  const f = makeFixture(t);
  const service = createAccountService({
    homePath: (...parts) => path.join(f.root, ...parts),
    dataDir: () => f.dataDir,
    stateDir: () => f.stateDir,
    usageStateDir: () => f.stateDir,
    platform: "linux",
    env: f.env,
    keyringAdapter: f.keyringAdapter
  });
  const vaultRoot = path.join(f.dataDir, "accounts", "antigravity");
  const backupsDir = path.join(vaultRoot, "backups");

  f.writeToken(makeCredential({ email: "one@example.com", sub: "sub-1", refreshToken: "rt-1" }));
  const a1 = service.addCurrentAccount({ alias: "one" }).account;
  f.writeToken(makeCredential({ email: "two@example.com", sub: "sub-2", refreshToken: "rt-2" }));
  const a2 = service.addCurrentAccount({ alias: "two" }).account;

  // Switch back and forth to generate rollback backups for both accounts in backups/
  service.switchAccount("one", { reload: false });
  service.switchAccount("two", { reload: false });
  assert.ok(fs.existsSync(backupsDir));
  const backupsBefore = fs.readdirSync(backupsDir).filter(n => n.endsWith(".enc"));
  assert.ok(backupsBefore.length >= 2);

  // Create per-account canonical usage cache for account 1
  fs.mkdirSync(f.stateDir, { recursive: true });
  const cache1 = path.join(f.stateDir, `antigravity-account-usage-${a1.id}.json`);
  fs.writeFileSync(cache1, JSON.stringify({ provider: "antigravity" }));

  // Remove account 1: removes its snapshot, backups, and cache while keeping account 2 intact
  service.removeAccount("one");
  assert.equal(fs.existsSync(path.join(vaultRoot, "snapshots", `${a1.id}.enc`)), false);
  assert.equal(fs.existsSync(cache1), false);
  assert.equal(fs.existsSync(path.join(vaultRoot, "snapshots", `${a2.id}.enc`)), true);
  // Remaining backups must belong only to account 2
  const backupsAfterFirst = fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).filter(n => n.endsWith(".enc")) : [];
  assert.ok(backupsAfterFirst.length < backupsBefore.length);

  // Remove last remaining account (account 2): purges empty vault & key, yet preserves live agy login token
  service.removeAccount("two");
  assert.equal(fs.existsSync(vaultRoot), false);
  assert.equal(fs.existsSync(path.join(f.dataDir, "accounts")), false);
  assert.equal(fs.existsSync(f.tokenFile), true);
  assert.equal(parseAgyCredential(fs.readFileSync(f.tokenFile)).email, "two@example.com");
});

test("reset preserves multi-account vault backup while cleaning caches; reset --force keeps active login and purges vault", (t) => {
  const f = makeFixture(t);
  const service = createAccountService({
    homePath: (...parts) => path.join(f.root, ...parts),
    dataDir: () => f.dataDir,
    stateDir: () => f.stateDir,
    usageStateDir: () => f.stateDir,
    platform: "linux",
    env: f.env,
    keyringAdapter: f.keyringAdapter
  });
  const vaultRoot = path.join(f.dataDir, "accounts", "antigravity");

  f.writeToken(makeCredential({ email: "one@example.com", sub: "sub-1", refreshToken: "rt-1" }));
  assert.equal(f.runCli(["acc", "add", "one", "--json"]).status, 0);
  f.writeToken(makeCredential({ email: "two@example.com", sub: "sub-2", refreshToken: "rt-2" }));
  assert.equal(f.runCli(["acc", "add", "two", "--json"]).status, 0);

  // Capture statusline to create per-account canonical usage cache
  assert.equal(f.runCli(["capture-antigravity", "--silent"], {
    session_id: "s-two",
    model: { id: "gemini-pro" },
    quota: { "gemini-5h": { remaining_fraction: 0.8, reset_in_seconds: 3600 } }
  }).status, 0);

  const perAccountBefore = fs.readdirSync(f.stateDir).filter(n => /^antigravity-account-usage-/.test(n));
  assert.equal(perAccountBefore.length, 1);

  // `ai-battery reset acc` and `ai-battery uninstall` are removed as redundant commands
  assert.equal(f.runCli(["reset", "acc"]).status, 1);
  assert.equal(f.runCli(["uninstall"]).status, 1);

  // 1) Default reset (`purgeVault: false`) cleans per-account caches & sessions, but preserves multi-account vault backup
  const reset = service.resetAccounts({ purgeVault: false, finalizeActiveLogin: false });
  assert.equal(reset.vaultPreserved, true);
  assert.equal(reset.accountCount, 2);
  assert.equal(fs.existsSync(vaultRoot), true);
  const perAccountAfterReset = fs.readdirSync(f.stateDir).filter(n => /^antigravity-account-usage-/.test(n));
  assert.equal(perAccountAfterReset.length, 0);

  // Simulate live token accidentally missing before `reset --force`; active account ("two") must be restored so reset never logs user out
  fs.rmSync(f.tokenFile, { force: true });
  f.keyringAdapter.delete();

  // 2) Full purge (`reset --force`) restores active login if missing, purges vault & empty accounts dir completely
  const purged = service.resetAccounts({ purgeVault: true, finalizeActiveLogin: true });
  assert.equal(purged.purged, true);
  assert.equal(purged.activeLoginRestored, true);
  assert.equal(fs.existsSync(vaultRoot), false);
  assert.equal(fs.existsSync(path.join(f.dataDir, "accounts")), false);
  assert.equal(fs.existsSync(f.tokenFile), true);
  assert.equal(parseAgyCredential(fs.readFileSync(f.tokenFile)).email, "two@example.com");
});

test("uninstall on Windows/macOS with OS keyring cleans redundant plaintext token file and keeps keyring login intact", (t) => {
  const f = makeFixture(t);
  let keyringSecret = null;
  const keyringAdapter = {
    available: () => true,
    read: () => (keyringSecret ? { ok: true, value: keyringSecret } : { ok: false, notFound: true }),
    write: (secret) => { keyringSecret = String(secret); return { ok: true }; },
    delete: () => { keyringSecret = null; return { ok: true }; }
  };
  const service = createAccountService({
    homePath: (...parts) => path.join(f.root, ...parts),
    dataDir: () => f.dataDir,
    stateDir: () => f.stateDir,
    usageStateDir: () => f.stateDir,
    platform: "win32",
    env: f.env,
    keyringAdapter
  });

  keyringSecret = makeCredential({ email: "active@example.com", sub: "sub-win", refreshToken: "rt-win" });
  service.addCurrentAccount({ alias: "main" });
  keyringSecret = makeCredential({ email: "other@example.com", sub: "sub-other", refreshToken: "rt-other" });
  service.addCurrentAccount({ alias: "other" });
  service.switchAccount("main", { reload: false });

  // switchAccount wrote both keyring and fallback file
  assert.equal(fs.existsSync(f.tokenFile), true);
  assert.ok(keyringSecret);

  const res = service.resetAccounts({ purgeVault: true, finalizeActiveLogin: true });
  assert.equal(res.purged, true);
  assert.equal(res.redundantTokenFileRemoved, true);
  assert.equal(fs.existsSync(f.tokenFile), false);
  assert.equal(fs.existsSync(path.join(f.dataDir, "accounts")), false);
  assert.equal(parseAgyCredential(Buffer.from(keyringSecret, "utf8")).email, "active@example.com");
});

test("cross-OS Windows and WSL share Gemini usage for same email even when refresh tokens produce different accountIds", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-cross-os-acct-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sharedUsageDir = path.join(root, "shared-usage");
  fs.mkdirSync(sharedUsageDir, { recursive: true });

  const makeSide = (side, refreshToken) => {
    const home = path.join(root, side, "home");
    const stateDir = path.join(root, side, "state");
    const dataDir = path.join(root, side, "data");
    const tokenFile = path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    // Real agy credentials omit JWT id_token/sub and only store id_token_email.
    const raw = JSON.stringify({
      token: {
        access_token: `at-${side}`,
        token_type: "Bearer",
        refresh_token: refreshToken,
        expiry: "2099-01-01T00:00:00Z"
      },
      auth_method: "consumer",
      id_token_email: "shared-user@example.com",
      user_tier: "g1-pro-tier"
    });
    fs.writeFileSync(tokenFile, raw, { mode: 0o600 });
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      AI_BATTERY_STATE_DIR: stateDir,
      AI_BATTERY_DATA_DIR: dataDir,
      AI_BATTERY_SHARED_USAGE_STATE_DIR: sharedUsageDir,
      AI_BATTERY_ACCOUNT_STORAGE: "file",
      AI_BATTERY_DISABLE_PLAN_FETCH: "1",
      AI_BATTERY_NO_UPDATE_CHECK: "1",
      AI_BATTERY_COLUMNS: "120"
    };
    const run = (args, input) => spawnSync(process.execPath, [CLI, ...args], {
      env,
      input: input === undefined ? undefined : (typeof input === "string" ? input : JSON.stringify(input)),
      encoding: "utf8",
      timeout: 10000
    });
    return { home, stateDir, dataDir, tokenFile, env, run };
  };

  const wsl = makeSide("wsl", "rt-wsl-unique-token");
  const win = makeSide("windows", "rt-windows-different-token");

  const addWsl = wsl.run(["acc", "add", "--json"]);
  assert.equal(addWsl.status, 0, addWsl.stderr + addWsl.stdout);
  const addWin = win.run(["acc", "add", "main", "--json"]);
  assert.equal(addWin.status, 0, addWin.stderr + addWin.stdout);

  const wslAccount = JSON.parse(addWsl.stdout).account;
  const winAccount = JSON.parse(addWin.stdout).account;
  assert.notEqual(wslAccount.id, winAccount.id, "separate refresh tokens without sub produce distinct local IDs");
  assert.equal(deriveAccountUsageKey(wslAccount), deriveAccountUsageKey(winAccount), "usageKey matches across OSes");

  // WSL receives fresh live statusLine usage (94% 5h, 4% 7d).
  const cap = wsl.run(["capture-antigravity", "--silent"], {
    session_id: "s-wsl",
    model: { id: "Gemini 4 Neon (High)" },
    quota: {
      "gemini-5h": { remaining_fraction: 0.94, reset_in_seconds: 14000 },
      "gemini-weekly": { remaining_fraction: 0.04, reset_in_seconds: 300000 }
    }
  });
  assert.equal(cap.status, 0, cap.stderr);

  // Windows side (with different local accountId) must immediately read WSL's live 94% / 4% usage!
  const winJson = win.run(["--provider", "gemini", "--json"]);
  assert.equal(winJson.status, 0, winJson.stderr);
  const winRow = JSON.parse(winJson.stdout).results[0];
  assert.equal(winRow.ok, true);
  assert.equal(winRow.percentRemaining, 94);
  assert.equal(winRow.secondary.remainingPercent, 4);
  assert.equal(winRow.accounts.items[0].fiveHour.remainingPercent, 94);
  assert.equal(winRow.accounts.items[0].weekly.remainingPercent, 4);
  assert.equal(winRow.accounts.items[0].stale, false);

  // Privacy invariant: plaintext email must never appear in shared usage files.
  for (const name of fs.readdirSync(sharedUsageDir)) {
    if (name.endsWith(".json")) {
      const content = fs.readFileSync(path.join(sharedUsageDir, name), "utf8");
      assert.equal(content.includes("shared-user@example.com"), false, `plaintext email leaked in ${name}`);
    }
  }

  // A stale/failed refresh written for Windows local ID must never clobber the fresh shared usageKey reading.
  const winService = createAccountService({
    homePath: (...parts) => path.join(win.home, ...parts),
    stateDir: () => win.stateDir,
    usageStateDir: () => sharedUsageDir,
    dataDir: () => win.dataDir,
    env: win.env,
    noKeyring: true
  });
  winService.getQuotaStore().put(winAccount.id, {
    fiveHour: { remainingPercent: 56, resetsAt: "2020-01-01T00:00:00.000Z", group: "Gemini Models" },
    weekly: { remainingPercent: 14, resetsAt: "2099-01-01T00:00:00.000Z", group: "Gemini Models" },
    groups: [],
    quotas: [],
    plan: "Pro",
    updatedAt: "2020-01-01T00:00:00.000Z",
    stale: true,
    error: "Please sign in"
  }, { usageKey: deriveAccountUsageKey(winAccount) });

  const afterFail = winService.listAccounts();
  assert.equal(afterFail.accounts[0].fiveHour.remainingPercent, 94);
  assert.equal(afterFail.accounts[0].weekly.remainingPercent, 4);
  assert.equal(afterFail.accounts[0].stale, false);
});

test("unified bar reads WSL live Gemini account usage even when Windows active account differs or is expired", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-bar-agy-cross-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sharedUsageDir = path.join(root, "shared-usage");
  const wslState = path.join(root, "wsl-state");
  const winState = path.join(root, "win-state");
  fs.mkdirSync(sharedUsageDir, { recursive: true });
  fs.mkdirSync(wslState, { recursive: true });
  fs.mkdirSync(winState, { recursive: true });

  const { createAntigravityIntegration } = await import("../lib/providers/antigravity.js");
  const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
  const writeJsonAtomic = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };

  const wslAgy = createAntigravityIntegration({
    homePath: (...p) => path.join(root, "wsl-home", ...p),
    stateDir: () => wslState,
    usageStateDir: () => sharedUsageDir,
    readJson,
    readUserJsonObject: () => ({ ok: true, value: {}, exists: false }),
    readConfig: () => ({}),
    writeConfig: () => {},
    writeJsonAtomic,
    samePath: (a, b) => a === b,
    shellArg: s => s,
    scriptDir: () => root,
    isProviderRunning: () => false,
    getActiveAccountContext: () => ({ id: "acct_wsl_b", usageKey: "key_account_b" })
  });
  const winAgy = createAntigravityIntegration({
    homePath: (...p) => path.join(root, "win-home", ...p),
    stateDir: () => winState,
    usageStateDir: () => sharedUsageDir,
    readJson,
    readUserJsonObject: () => ({ ok: true, value: {}, exists: false }),
    readConfig: () => ({}),
    writeConfig: () => {},
    writeJsonAtomic,
    samePath: (a, b) => a === b,
    shellArg: s => s,
    scriptDir: () => root,
    isProviderRunning: () => false,
    getActiveAccountContext: () => ({ id: "acct_win_a", usageKey: "key_account_a" })
  });

  // WSL captures fresh 62% / 90% for Account B.
  wslAgy.capture({
    session_id: "s-wsl-b",
    model: { id: "Gemini 4 Neon (High)" },
    quota: {
      "gemini-5h": { remaining_fraction: 0.62, reset_in_seconds: 12000 },
      "gemini-weekly": { remaining_fraction: 0.90, reset_in_seconds: 500000 }
    }
  });

  // Strict local Windows read stays isolated to Windows Account A (no bleed).
  const strictWin = winAgy.read();
  assert.equal(strictWin.ok, false);

  // Unified bar with tab session accountOverride reads WSL Account B's live 62% / 90%.
  const tabOverride = winAgy.read({ accountOverride: { id: "acct_wsl_b", usageKey: "key_account_b" }, runningOverride: true });
  assert.equal(tabOverride.ok, true);
  assert.equal(tabOverride.percentRemaining, 62);
  assert.equal(tabOverride.secondary.remainingPercent, 90);
  assert.equal(tabOverride.running, true);

  // Unified bar fallback (allowLiveFallback: true) also recovers live Account B when Windows Account A is unavailable/expired.
  const liveFallback = winAgy.read({ allowLiveFallback: true });
  assert.equal(liveFallback.ok, true);
  assert.equal(liveFallback.percentRemaining, 62);
  assert.equal(liveFallback.secondary.remainingPercent, 90);
});

test("account service normalizes legacy Starter Quota plan, keeps Gemini summary from mixed cache, and prevents statusline plan regression", (t) => {
  const f = makeFixture(t);
  const service = createAccountService({
    homePath: (...parts) => path.join(f.root, ...parts),
    stateDir: () => f.stateDir,
    dataDir: () => f.dataDir,
    env: f.env,
    keyringAdapter: f.keyringAdapter
  });

  f.writeToken(makeCredential({ email: "starter@example.com", sub: "sub-starter", refreshToken: "rt-starter", userTier: "" }));
  const added = service.addCurrentAccount({ alias: "starter" });
  const usageKey = deriveAccountUsageKey(added.account);

  // Simulate legacy registry & cache entries written before g1-plus-tier mapping and Gemini-primary summary.
  const vault = service.getVault();
  const reg = vault.loadRegistry();
  reg.accounts[0].plan = "Antigravity Starter Quota";
  vault.saveRegistry(reg);

  const cachePath = service.getQuotaStore().cacheFilePath;
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify({
    version: 1,
    accounts: {
      [added.account.id]: {
        fiveHour: { remainingPercent: 98, resetsAt: "2099-12-05T20:48:00.000Z", group: "Gemini Models" },
        weekly: { remainingPercent: 50, resetsAt: "2099-12-12T10:41:00.000Z", group: "Claude and GPT models" },
        groups: [
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-5h", window: "5h", remainingPercent: 100, resetsAt: null, group: "Claude and GPT models" },
              { id: "3p-weekly", window: "weekly", remainingPercent: 50, resetsAt: "2099-12-12T10:41:00.000Z", group: "Claude and GPT models" }
            ]
          },
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", window: "5h", remainingPercent: 98, resetsAt: "2099-12-05T20:48:00.000Z", group: "Gemini Models" },
              { id: "gemini-weekly", window: "weekly", remainingPercent: 73, resetsAt: "2099-12-12T09:32:00.000Z", group: "Gemini Models" }
            ]
          }
        ],
        quotas: [],
        plan: "Antigravity Starter Quota",
        updatedAt: "2026-12-05T15:00:00.000Z",
        stale: false,
        error: null
      }
    }
  }, null, 2));

  const listed = service.listAccounts().accounts[0];
  assert.equal(listed.plan, "Plus");
  assert.equal(listed.fiveHour.remainingPercent, 98);
  assert.equal(listed.weekly.remainingPercent, 73);
  assert.equal(listed.limitGroup, "Gemini Models");

  // Simulate another OS refreshing the shared cache after subscription upgrade to Pro,
  // while local registry.json still holds stale "Antigravity Starter Quota".
  service.getQuotaStore().put(added.account.id, {
    fiveHour: { remainingPercent: 98, resetsAt: "2099-12-05T20:48:00.000Z", group: "Gemini Models" },
    weekly: { remainingPercent: 73, resetsAt: "2099-12-12T09:32:00.000Z", group: "Gemini Models" },
    groups: [],
    quotas: [],
    plan: "Pro",
    updatedAt: "2026-12-05T15:10:00.000Z"
  }, { usageKey });

  // Local statusline update must preserve shared "Pro" plan and Gemini primary windows.
  const recordedId = service.recordActiveStatuslineQuota({
    quotas: [
      { id: "3p-5h", remainingPercent: 100, windowMinutes: 300, resetsAt: null },
      { id: "3p-weekly", remainingPercent: 50, windowMinutes: 10080, resetsAt: "2099-12-12T10:41:00.000Z" },
      { id: "gemini-5h", remainingPercent: 95, windowMinutes: 300, resetsAt: "2099-12-05T20:48:00.000Z" },
      { id: "gemini-weekly", remainingPercent: 72, windowMinutes: 10080, resetsAt: "2099-12-12T09:32:00.000Z" }
    ]
  });
  assert.equal(recordedId, added.account.id);

  const afterStatusline = service.listAccounts().accounts[0];
  assert.equal(afterStatusline.plan, "Pro");
  assert.equal(afterStatusline.fiveHour.remainingPercent, 95);
  assert.equal(afterStatusline.weekly.remainingPercent, 72);
  assert.equal(afterStatusline.limitGroup, "Gemini Models");
  assert.equal(afterStatusline.groups.length, 2);
});

test("empty agy session stays empty on account switch instead of opening --continue, while active sessions resume", (t) => {
  const f = makeFixture(t);
  assert.deepEqual(
    buildResumeArgs(["--dangerously-skip-permissions"], null),
    ["--dangerously-skip-permissions"]
  );
  assert.deepEqual(
    buildResumeArgs(["--dangerously-skip-permissions", "-c"], null, { preserveContinue: true }),
    ["--dangerously-skip-permissions", "--continue"]
  );
  assert.deepEqual(
    buildResumeArgs(["--dangerously-skip-permissions", "-c"], null, { preserveContinue: false }),
    ["--dangerously-skip-permissions"]
  );
  assert.equal(extractInitialConversationId(["--dangerously-skip-permissions", "--resume", "conv-init"]), "conv-init");
  assert.equal(extractInitialConversationId(["--conversation=conv-eq"]), "conv-eq");
  assert.equal(extractInitialConversationId(["--dangerously-skip-permissions"]), null);

  // End-to-end supervisor test: empty session switches cleanly without --continue or --resume.
  const runsFile = path.join(f.root, "empty-runs.json");
  const fakeAgy = path.join(f.root, "fake-empty-agy.mjs");
  fs.writeFileSync(fakeAgy, `
import fs from "node:fs";
import path from "node:path";
import { createAgySessionIpc } from ${JSON.stringify(fileURLToPath(new URL("../lib/accounts/session-ipc.js", import.meta.url)))};

const runsFile = ${JSON.stringify(runsFile)};
const runs = fs.existsSync(runsFile) ? JSON.parse(fs.readFileSync(runsFile, "utf8")) : [];
runs.push(process.argv.slice(2));
fs.writeFileSync(runsFile, JSON.stringify(runs));

const sessionId = process.env.AI_BATTERY_AGY_SESSION;
if (runs.length === 1 && sessionId) {
  const ipc = createAgySessionIpc(path.join(process.env.AI_BATTERY_STATE_DIR, "agy-sessions"));
  ipc.triggerReload({ sessionId, accountId: "acct_next", alias: "sub1", conversationId: null, signalNow: false });
  process.exit(0);
}
process.exit(0);
`, "utf8");

  const res = spawnSync(process.execPath, [SUPERVISOR, "--", fakeAgy, "--dangerously-skip-permissions"], {
    env: f.env,
    encoding: "utf8",
    timeout: 10000
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const runs = JSON.parse(fs.readFileSync(runsFile, "utf8"));
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0], ["--dangerously-skip-permissions"]);
  assert.deepEqual(runs[1], ["--dangerously-skip-permissions"]);
});

test("split-pane account switch reloads all live agy sessions and preserves each pane's conversation or empty state", (t) => {
  const f = makeFixture(t);
  const ipc = createAgySessionIpc(path.join(f.stateDir, "agy-sessions"));
  ipc.registerSession({
    sessionId: "agy-pane-left",
    childPid: 999991,
    supervisorPid: process.pid,
    cwd: "/work/project-a",
    args: ["--dangerously-skip-permissions"],
    conversationId: null,
    resetConversation: true
  });
  ipc.registerSession({
    sessionId: "agy-pane-right",
    childPid: 999992,
    supervisorPid: process.pid,
    cwd: "/work/project-b",
    args: ["--dangerously-skip-permissions"],
    conversationId: "conv-right-123",
    resetConversation: true
  });

  // Clearing a conversation (e.g. /new in left pane after previously chatting) resets conversationId to null.
  ipc.updateSessionContext("agy-pane-left", { conversationId: "conv-old" });
  assert.equal(ipc.readSession("agy-pane-left").conversationId, "conv-old");
  ipc.updateSessionContext("agy-pane-left", { conversationId: null, clearConversation: true });
  assert.equal(ipc.readSession("agy-pane-left").conversationId, null);
  assert.equal(ipc.readSession("agy-pane-left").hasObservedStatusline, true);

  // Broadcast reload (no sessionId) targets BOTH panes with each pane's own conversationId.
  const broadcast = ipc.triggerReload({ accountId: "acct_next", alias: "sub2", signalNow: false });
  assert.equal(broadcast.sessions.length, 2);
  const leftReq = ipc.consumeSwitchRequest("agy-pane-left");
  const rightReq = ipc.consumeSwitchRequest("agy-pane-right");
  assert.equal(leftReq.accountId, "acct_next");
  assert.equal(leftReq.conversationId, null);
  assert.equal(rightReq.accountId, "acct_next");
  assert.equal(rightReq.conversationId, "conv-right-123");

  // Inside-session reload (allSessions + deferSessionId) marks only the caller deferred while targeting sibling too.
  const deferred = ipc.triggerReload({
    allSessions: true,
    deferSessionId: "agy-pane-left",
    accountId: "acct_third",
    alias: "sub3",
    signalNow: false
  });
  assert.equal(deferred.sessions.length, 2);
  assert.equal(deferred.sessions.find(s => s.sessionId === "agy-pane-left").deferred, true);
  assert.equal(deferred.sessions.find(s => s.sessionId === "agy-pane-right").deferred, false);
});

test("vault preserves login installation_id and isolated quota queries reuse the account installation_id", (t) => {
  const f = makeFixture(t);
  const service = createAccountService({
    homePath: (...parts) => path.join(f.root, ...parts),
    stateDir: () => f.stateDir,
    dataDir: () => f.dataDir,
    platform: "linux",
    env: f.env,
    keyringAdapter: f.keyringAdapter
  });
  const vault = service.getVault();
  const preferredId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const reg = vault.loadRegistry();
  const savedId = vault.ensureAccountInstallationId(reg, "acct_custom_1", { preferredInstallId: preferredId });
  assert.equal(savedId, preferredId);
  assert.equal(vault.readAccountInstallationId("acct_custom_1"), preferredId);

  if (process.platform === "linux") {
    const observedFile = path.join(f.root, "observed-install-id.txt");
    const fakeBin = path.join(f.root, "fake-agy-usage.sh");
    fs.writeFileSync(fakeBin, `#!/bin/sh
cat "$HOME/.gemini/antigravity-cli/installation_id" > ${JSON.stringify(observedFile)} 2>/dev/null || true
printf '%s\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.8,"reset_time":"2099-01-01T00:00:00Z"}]}]}}}'
`, { mode: 0o755 });
    const quota = fetchQuotaViaAgyCli({
      agyBin: fakeBin,
      tokenRaw: Buffer.from(makeCredential({ email: "iso@example.com", sub: "sub-iso", refreshToken: "rt-iso" }), "utf8"),
      installationId: preferredId,
      isolated: true,
      env: f.env,
      platform: "linux"
    });
    assert.equal(quota.fiveHour.remainingPercent, 80);
    assert.equal(fs.readFileSync(observedFile, "utf8").trim(), preferredId);
  }
});

test("getHudAccountsSummary skips OS keyring probe when no multi-account vault entries exist", (t) => {
  const f = makeFixture(t);
  let keyringReads = 0;
  const countingKeyring = {
    available: () => true,
    read: () => {
      keyringReads += 1;
      return { ok: false, notFound: true, value: null, error: null };
    },
    write: () => ({ ok: true }),
    del: () => ({ ok: true })
  };
  const service = createAccountService({
    homePath: (...parts) => path.join(f.root, ...parts),
    stateDir: () => f.stateDir,
    dataDir: () => f.dataDir,
    platform: "win32",
    env: f.env,
    keyringAdapter: countingKeyring
  });
  const summary = service.getHudAccountsSummary({ provider: "antigravity" });
  assert.equal(summary.supported, true);
  assert.equal(summary.count, 0);
  assert.deepEqual(summary.items, []);
  assert.equal(keyringReads, 0, "HUD poll must not spawn OS keyring subprocess when 0 accounts are stored");
});

test("Linux D-Bus address parsing handles unix sockets, disabled sentinel, and unsupported transports with install guidance", () => {
  assert.deepEqual(resolveSessionBusAddress({ DBUS_SESSION_BUS_ADDRESS: "disabled:" }), {
    ok: false,
    disabled: true,
    unsupported: false,
    connectTarget: null
  });
  assert.deepEqual(resolveSessionBusAddress({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }), {
    ok: true,
    disabled: false,
    unsupported: false,
    connectTarget: "/run/user/1000/bus"
  });
  assert.deepEqual(resolveSessionBusAddress({ DBUS_SESSION_BUS_ADDRESS: "unix:abstract=/tmp/dbus-abc" }), {
    ok: true,
    disabled: false,
    unsupported: false,
    connectTarget: "\0/tmp/dbus-abc"
  });
  assert.deepEqual(resolveSessionBusAddress({ DBUS_SESSION_BUS_ADDRESS: "nonce-tcp:host=127.0.0.1,port=1234" }), {
    ok: false,
    disabled: false,
    unsupported: true,
    connectTarget: null
  });

  clearLinuxKeyringCache();
  const diag = diagnoseKeyring({
    platform: "linux",
    env: { PATH: "/nonexistent", DBUS_SESSION_BUS_ADDRESS: "nonce-tcp:host=127.0.0.1,port=1234" }
  });
  if (process.platform === "linux" && !process.env.WSL_DISTRO_NAME) {
    assert.equal(diag.available, false);
    assert.equal(diag.backend, "none");
    assert.ok(diag.installHint && /libsecret/.test(diag.installHint));
  }
  const disabledDiag = diagnoseKeyring({
    platform: "linux",
    env: { PATH: process.env.PATH, DBUS_SESSION_BUS_ADDRESS: "disabled:" }
  });
  assert.equal(disabledDiag.available, false);
  assert.equal(disabledDiag.backend, "none");
  assert.equal(disabledDiag.installHint, null);
  clearLinuxKeyringCache();
});

test("Linux isolated quota and login disable D-Bus properly and Linux desktop with keyring uses live backup-restore login", async (t) => {
  if (process.platform !== "linux") return;
  const f = makeFixture(t);

  // 1) Isolated quota query must set DBUS_SESSION_BUS_ADDRESS=disabled: and isolate XDG_CONFIG_HOME
  const envOut = path.join(f.root, "iso-env.txt");
  const fakeQuotaBin = path.join(f.root, "fake-agy-quota.sh");
  fs.writeFileSync(fakeQuotaBin, `#!/bin/sh
printf 'DBUS=%s\nXDG=%s\nHOME=%s\n' "$DBUS_SESSION_BUS_ADDRESS" "$XDG_CONFIG_HOME" "$HOME" > ${JSON.stringify(envOut)}
printf '%s\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.7,"reset_time":"2099-01-01T00:00:00Z"}]}]}}}'
`, { mode: 0o755 });
  const quota = fetchQuotaViaAgyCli({
    agyBin: fakeQuotaBin,
    tokenRaw: Buffer.from(makeCredential({ email: "iso2@example.com", sub: "sub-iso2", refreshToken: "rt-iso2" }), "utf8"),
    isolated: true,
    env: { ...f.env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", XDG_CONFIG_HOME: "/tmp/should-not-leak" },
    platform: "linux"
  });
  assert.equal(quota.fiveHour.remainingPercent, 70);
  const envText = fs.readFileSync(envOut, "utf8");
  assert.match(envText, /^DBUS=disabled:$/m);
  assert.doesNotMatch(envText, /should-not-leak/);
  assert.match(envText, /^XDG=.*\/\.config$/m);

  // 2) Linux with active keyring uses live backup/clear/login/restore flow without breaking D-Bus
  const credA = makeCredential({ email: "first@example.com", sub: "sub-first", refreshToken: "rt-first" });
  const credB = makeCredential({ email: "second@example.com", sub: "sub-second", refreshToken: "rt-second" });
  let keyringSecret = credA;
  const liveKeyring = {
    available: () => true,
    diagnose: () => ({ available: true, backend: "dbus", installHint: null, error: null }),
    read: () => (keyringSecret ? { ok: true, notFound: false, value: keyringSecret, error: null } : { ok: false, notFound: true, value: null, error: null }),
    write: (secret) => { keyringSecret = String(secret); return { ok: true, error: null }; },
    delete: () => { keyringSecret = null; return { ok: true, notFound: false, error: null }; }
  };
  const fakeLoginBin = path.join(f.root, "fake-agy-login.sh");
  const loginDbusOut = path.join(f.root, "login-dbus.txt");
  fs.writeFileSync(fakeLoginBin, `#!/bin/sh
printf '%s' "$DBUS_SESSION_BUS_ADDRESS" > ${JSON.stringify(loginDbusOut)}
mkdir -p ${JSON.stringify(path.dirname(f.tokenFile))}
cat > ${JSON.stringify(f.tokenFile)} <<'EOF'
${credB}
EOF
sleep 0.4
`, { mode: 0o755 });
  const serviceWithKeyring = createAccountService({
    homePath: (...parts) => path.join(f.root, ...parts),
    stateDir: () => f.stateDir,
    dataDir: () => f.dataDir,
    platform: "linux",
    env: { ...f.env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
    keyringAdapter: liveKeyring,
    quotaFetcher: () => ({ fiveHour: { remainingPercent: 90, resetsAt: null }, weekly: { remainingPercent: 80, resetsAt: null }, groups: [], quotas: [], updatedAt: new Date().toISOString() })
  });
  const loginRes = await serviceWithKeyring.loginNewAccount({ alias: "second", agyBin: fakeLoginBin, refresh: false });
  assert.equal(loginRes.ok, true);
  assert.equal(loginRes.account.email, "second@example.com");
  assert.equal(loginRes.activated, false);
  // Original account A must be snapshotted and restored in keyring, and D-Bus must have stayed intact for browser opening.
  assert.equal(fs.readFileSync(loginDbusOut, "utf8"), "unix:path=/run/user/1000/bus");
  assert.equal(parseAgyCredential(keyringSecret).email, "first@example.com");
  const listed = serviceWithKeyring.listAccounts();
  assert.equal(listed.accounts.length, 2);
  assert.equal(listed.accounts.find(a => a.active)?.email, "first@example.com");

  // 3) Live Linux D-Bus Secret Service fallback round-trip (only when org.freedesktop.secrets is running)
  clearLinuxKeyringCache();
  const liveDiag = diagnoseKeyring({ platform: "linux", env: { ...process.env, AI_BATTERY_LINUX_KEYRING_BACKEND: "dbus" } });
  if (liveDiag.available && liveDiag.backend === "dbus") {
    const svc = "ai-battery-test";
    const usr = `unit-${process.pid}-${Date.now()}`;
    const payload = JSON.stringify({ test: true, usr });
    const envDbus = { ...process.env, AI_BATTERY_LINUX_KEYRING_BACKEND: "dbus" };
    try {
      assert.equal(writeKeyring({ service: svc, user: usr, secret: payload, platform: "linux", env: envDbus }).ok, true);
      const got = readKeyring({ service: svc, user: usr, platform: "linux", env: envDbus });
      assert.equal(got.ok, true);
      assert.equal(got.value, payload);
    } finally {
      const del = deleteKeyring({ service: svc, user: usr, platform: "linux", env: envDbus });
      assert.equal(del.ok, true);
    }
    const after = readKeyring({ service: svc, user: usr, platform: "linux", env: envDbus });
    assert.equal(after.ok, false);
    assert.equal(after.notFound, true);
  }
  clearLinuxKeyringCache();
});

test("dual-slot agy v1.6 unified and legacy credentials support login capture, restore, and clean switching", async (t) => {
  const f = makeFixture(t);
  const legacyCred = makeCredential({ email: "legacy@example.com", sub: "sub-legacy", refreshToken: "rt-legacy" });
  const unifiedCred = JSON.stringify({
    token: {
      access_token: "at-unified",
      refresh_token: "rt-unified",
      token_type: "Bearer",
      expiry: new Date(Date.now() + 3600 * 1000).toISOString()
    },
    auth_method: "consumer",
    unified: true,
    id_token_email: "unified@example.com"
  });

  const slots = new Map([["antigravity", legacyCred]]);
  const dualKeyring = {
    supportsUsers: true,
    available: () => true,
    diagnose: () => ({ available: true, backend: "dbus", installHint: null, error: null }),
    read: (user = "antigravity") => (slots.has(user)
      ? { ok: true, notFound: false, value: slots.get(user), error: null }
      : { ok: false, notFound: true, value: null, error: null }),
    write: (secret, user = "antigravity") => { slots.set(user, String(secret)); return { ok: true, error: null }; },
    delete: (user = "antigravity") => {
      const existed = slots.delete(user);
      return { ok: true, notFound: !existed, error: null };
    }
  };

  // Fake agy binary writes a unified credential into a sidecar file that our keyring hook picks up, simulating agy v1.6.0.
  const triggerFile = path.join(f.root, "unified-saved.flag");
  const dualKeyringWithTrigger = {
    ...dualKeyring,
    read: (user = "antigravity") => {
      if (user === "antigravity-unified" && !slots.has(user) && fs.existsSync(triggerFile)) {
        slots.set("antigravity-unified", unifiedCred);
      }
      return dualKeyring.read(user);
    }
  };

  const fakeAgy = path.join(f.root, "fake-agy-unified-login.sh");
  fs.writeFileSync(fakeAgy, `#!/bin/sh
touch ${JSON.stringify(triggerFile)}
sleep 5
`, { mode: 0o755 });

  const service = createAccountService({
    homePath: (...parts) => path.join(f.root, ...parts),
    stateDir: () => f.stateDir,
    dataDir: () => f.dataDir,
    platform: "linux",
    env: f.env,
    keyringAdapter: dualKeyringWithTrigger,
    quotaFetcher: () => ({ fiveHour: { remainingPercent: 85, resetsAt: null }, weekly: { remainingPercent: 75, resetsAt: null }, groups: [], quotas: [], updatedAt: new Date().toISOString() })
  });

  const added = await service.loginNewAccount({ alias: "uni", agyBin: fakeAgy, refresh: false });
  assert.equal(added.ok, true);
  assert.equal(added.account.email, "unified@example.com");
  assert.equal(added.activated, false);
  // Remove trigger after login completes so subsequent reads reflect actual vault writes.
  fs.rmSync(triggerFile, { force: true });

  // Previous legacy account must be restored into `antigravity` and `antigravity-unified` must be cleared so it does not shadow legacy.
  assert.equal(slots.has("antigravity-unified"), false);
  assert.equal(parseAgyCredential(slots.get("antigravity")).email, "legacy@example.com");

  // Switch to unified account -> writes `antigravity-unified` and clears `antigravity`.
  service.switchAccount("uni", { reload: false });
  assert.equal(slots.has("antigravity"), false);
  assert.equal(parseAgyCredential(slots.get("antigravity-unified")).email, "unified@example.com");
  assert.equal(parseAgyCredential(slots.get("antigravity-unified")).unified, true);

  // Switch back to legacy account -> writes `antigravity` and clears `antigravity-unified`.
  service.switchAccount("legacy@example.com", { reload: false });
  assert.equal(slots.has("antigravity-unified"), false);
  assert.equal(parseAgyCredential(slots.get("antigravity")).email, "legacy@example.com");
});

test("re-adding a re-authenticated unified credential updates the existing account instead of duplicating it", (t) => {
  const f = makeFixture(t);
  const legacyNoSub = JSON.stringify({
    token: {
      access_token: "at-old",
      refresh_token: "rt-old-fingerprint",
      token_type: "Bearer",
      expiry: "2026-01-01T00:00:00Z"
    },
    auth_method: "consumer",
    id_token_email: "same@example.com"
  });
  const unifiedReauth = JSON.stringify({
    token: {
      access_token: "at-new",
      refresh_token: "rt-new-different-fingerprint",
      token_type: "Bearer",
      expiry: "2099-01-01T00:00:00Z"
    },
    auth_method: "consumer",
    unified: true,
    id_token_email: "same@example.com"
  });

  const slots = new Map([["antigravity", legacyNoSub]]);
  const dualKeyring = {
    supportsUsers: true,
    available: () => true,
    diagnose: () => ({ available: true, backend: "dbus", installHint: null, error: null }),
    read: (user = "antigravity") => (slots.has(user)
      ? { ok: true, notFound: false, value: slots.get(user), error: null }
      : { ok: false, notFound: true, value: null, error: null }),
    write: (secret, user = "antigravity") => { slots.set(user, String(secret)); return { ok: true, error: null }; },
    delete: (user = "antigravity") => {
      const existed = slots.delete(user);
      return { ok: true, notFound: !existed, error: null };
    }
  };

  const service = createAccountService({
    homePath: (...parts) => path.join(f.root, ...parts),
    stateDir: () => f.stateDir,
    dataDir: () => f.dataDir,
    platform: "linux",
    env: f.env,
    keyringAdapter: dualKeyring
  });

  const first = service.addCurrentAccount({ alias: "main", refresh: false });
  assert.equal(first.ok, true);
  assert.equal(first.updated, false);
  const originalId = first.account.id;
  const originalInstallId = service.getVault().readAccountInstallationId(originalId);

  // Simulate agy v1.6 re-authentication writing a new unified token with a different refresh_token.
  slots.set("antigravity-unified", unifiedReauth);
  const second = service.addCurrentAccount({ refresh: false });
  assert.equal(second.ok, true);
  assert.equal(second.updated, true);
  assert.equal(second.account.id, originalId);
  assert.equal(second.account.alias, "main");
  assert.equal(service.listAccounts().accounts.length, 1);
  assert.equal(service.getVault().loadSnapshot(originalId).unified, true);
  assert.equal(service.getVault().readAccountInstallationId(originalId), originalInstallId);
});
