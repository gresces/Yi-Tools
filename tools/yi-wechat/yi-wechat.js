#!/usr/bin/env bun
// yi-wechat — bridge Yi's agent.omp events to WeChat and publish incoming
// WeChat messages back to Yi.
//
// Built on @wechatbot/wechatbot (iLink Bot SDK). WeChat requires a one-time
// QR login; credentials persist under ~/.wechatbot.

import { WeChatBot, NoContextError, ApiError, AuthError } from "@wechatbot/wechatbot";
import qrcode from "qrcode-terminal";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline/promises";

const VERSION = "0.1.0";

const DEFAULTS = {
  consumer: "yi-wechat",
  types: "agent.omp",
  patterns: "",
  source: "wechat",
  incoming_type: "wechat.received",
  trigger_type: "agent.run",
  target: "",
  storage_dir: "~/.wechatbot",
  prefix: "",
  poll_timeout: 25,
  skip_history: true,
  dry_run: false,
};

class ConfigError extends Error {}

function log(message) {
  console.log(`yi-wechat: ${message}`);
}

function fail(message) {
  console.error(`yi-wechat: ${message}`);
}

function configHome() {
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "yi");
}

function busConfigPath() {
  return path.join(configHome(), "bus.conf");
}

function toolConfigPath() {
  return path.join(configHome(), "wechat.conf");
}

function stateDir() {
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "yi-wechat");
}

function targetPath() {
  return path.join(stateDir(), "target");
}

function expandHome(value) {
  if (!value) return value;
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function readIni(file, strict) {
  const values = {};
  if (!fs.existsSync(file)) return values;
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) return;
    if (line.startsWith("[")) {
      if (strict) throw new ConfigError(`${file}:${index + 1}: sections are not supported`);
      return;
    }
    const eq = line.indexOf("=");
    if (eq < 0) throw new ConfigError(`${file}:${index + 1}: expected key = value`);
    const key = line.slice(0, eq).trim().toLowerCase();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[0] === value[value.length - 1]) {
      value = value.slice(1, -1);
    }
    if (!key) throw new ConfigError(`${file}:${index + 1}: empty key`);
    values[key] = value;
  });
  return values;
}

function writeAtomic(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(temporary, text, { mode });
  fs.chmodSync(temporary, mode);
  fs.renameSync(temporary, file);
}

function parseBool(value, name) {
  const lowered = String(value).trim().toLowerCase();
  if (["true", "yes", "on", "1"].includes(lowered)) return true;
  if (["false", "no", "off", "0"].includes(lowered)) return false;
  throw new ConfigError(`${name} must be true or false`);
}

function parseIntRange(value, name, minimum, maximum) {
  const number = Number.parseInt(String(value).trim(), 10);
  if (!Number.isFinite(number) || number < minimum || number > maximum) {
    throw new ConfigError(`${name} must be ${minimum}..${maximum}`);
  }
  return number;
}

function splitList(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

class Bus {
  constructor() {
    const values = readIni(busConfigPath(), false);
    let scheme = (values.scheme || "http").trim() || "http";
    let host = (values.host || "127.0.0.1").trim() || "127.0.0.1";
    let port = (values.port || "9092").trim() || "9092";
    let token = values.token || "";
    let url = (values.url || "").trim();
    const envUrl = (process.env.YI_URL || "").trim();
    const envToken = (process.env.YI_TOKEN || "").trim();
    if (envUrl) url = envUrl;
    if (envToken) token = envToken;
    this.base = url ? url.replace(/\/+$/, "") : `${scheme}://${host}:${port}`;
    this.token = token;
  }

  async request(method, pathname, body, timeoutMs = 30000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    try {
      const response = await fetch(this.base + pathname, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      return { status: response.status, text: await response.text() };
    } finally {
      clearTimeout(timer);
    }
  }
}

class Config {
  constructor() {
    this.bus = new Bus();
    this.path = process.env.YI_WECHAT_CONFIG || toolConfigPath();
  }

  applyDefaults() {
    this.consumer = DEFAULTS.consumer;
    this.types = splitList(DEFAULTS.types);
    this.patterns = [];
    this.source = DEFAULTS.source;
    this.incomingType = DEFAULTS.incoming_type;
    this.triggerType = DEFAULTS.trigger_type;
    this.target = "";
    this.storageDir = expandHome(DEFAULTS.storage_dir);
    this.prefix = DEFAULTS.prefix;
    this.pollTimeout = DEFAULTS.poll_timeout;
    this.skipHistory = true;
    this.dryRun = false;
  }

  load(file, required = true) {
    const values = fs.existsSync(file) ? readIni(file, true) : {};
    if (!fs.existsSync(file) && required) throw new ConfigError(`cannot read config ${file}`);
    this.path = file;
    const known = new Set(["consumer", "types", "patterns", "source", "incoming_type", "trigger_type", "target", "storage_dir", "prefix", "poll_timeout", "skip_history", "dry_run"]);
    for (const key of Object.keys(values)) {
      if (!known.has(key)) throw new ConfigError(`${file}: unknown key '${key}'`);
    }
    this.consumer = (values.consumer || DEFAULTS.consumer).trim();
    if (!this.consumer) throw new ConfigError("consumer must not be empty");
    this.types = splitList(values.types || DEFAULTS.types);
    this.patterns = splitList(values.patterns || DEFAULTS.patterns);
    if (this.types.length === 0 && this.patterns.length === 0) {
      throw new ConfigError("types or patterns is required");
    }
    this.source = (values.source || DEFAULTS.source).trim();
    this.incomingType = (values.incoming_type || DEFAULTS.incoming_type).trim();
    this.triggerType = (values.trigger_type === undefined ? DEFAULTS.trigger_type : values.trigger_type).trim();
    if (!this.source || !this.incomingType) throw new ConfigError("source and incoming_type must not be empty");
    this.target = (values.target || "").trim();
    this.storageDir = expandHome((values.storage_dir || DEFAULTS.storage_dir).trim());
    this.prefix = values.prefix === undefined ? DEFAULTS.prefix : values.prefix;
    this.pollTimeout = parseIntRange(values.poll_timeout || DEFAULTS.poll_timeout, "poll_timeout", 1, 60);
    this.skipHistory = parseBool(values.skip_history === undefined ? "true" : values.skip_history, "skip_history");
    this.dryRun = parseBool(values.dry_run === undefined ? "false" : values.dry_run, "dry_run");
  }
}

function utcNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function flatten(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function randomId() {
  return crypto.randomBytes(16).toString("hex");
}

function eventId(source, type, requestId) {
  return crypto.createHash("sha256").update(`${source}\x1f${type}\x1f${requestId}`).digest("hex").slice(0, 32);
}

function consumerPath(cfg) {
  return `/consumers/${encodeURIComponent(cfg.consumer)}`;
}

async function apiError(method, pathname, status) {
  log(`${method} ${pathname} failed with HTTP ${status}`);
}

async function register(cfg) {
  const pathname = consumerPath(cfg);
  const body = { types: cfg.types, patterns: cfg.patterns };
  let response = await cfg.bus.request("PUT", pathname, body);
  let created = response.status === 201;
  if (response.status === 409) {
    await cfg.bus.request("DELETE", pathname);
    response = await cfg.bus.request("PUT", pathname, body);
    created = response.status === 201;
  }
  if (response.status !== 200 && response.status !== 201) {
    await apiError("PUT", pathname, response.status);
    throw new Error("cannot register consumer");
  }
  log(`registered consumer '${cfg.consumer}' (${cfg.types.length} types, ${cfg.patterns.length} patterns)`);
  return created;
}

async function consumerNext(cfg, timeout) {
  const pathname = `${consumerPath(cfg)}/next?timeout=${timeout}`;
  const response = await cfg.bus.request("GET", pathname, undefined, (timeout + 5) * 1000);
  if (response.status === 204) return null;
  if (response.status !== 200) {
    await apiError("GET", pathname, response.status);
    throw new Error("cannot fetch the next event");
  }
  const payload = JSON.parse(response.text);
  return payload && payload.event ? payload.event : payload;
}

async function ack(cfg, id) {
  const response = await cfg.bus.request("POST", `${consumerPath(cfg)}/ack`, { id });
  if (response.status !== 200 && response.status !== 204) {
    await apiError("POST", "ack", response.status);
    return false;
  }
  log(`ack ${String(id).slice(0, 8)}`);
  return true;
}

async function nack(cfg, id, message) {
  const response = await cfg.bus.request("POST", `${consumerPath(cfg)}/nack`, { id, error: message });
  if (response.status !== 200 && response.status !== 204) {
    await apiError("POST", "nack", response.status);
  }
}

async function publish(cfg, event) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await cfg.bus.request("POST", "/events", event, 10000);
      if (response.status === 200 || response.status === 201) return true;
      await apiError("POST", "/events", response.status);
    } catch (error) {
      log(`publish failed: ${error.message}`);
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

async function drainHistory(cfg) {
  if (!cfg.skipHistory) return;
  let skipped = 0;
  for (;;) {
    let event;
    try {
      event = await consumerNext(cfg, 0.2);
    } catch (error) {
      log(`drain stopped: ${error.message}`);
      break;
    }
    if (!event) break;
    if (!event.id || !(await ack(cfg, event.id))) break;
    skipped += 1;
  }
  if (skipped) log(`skipped ${skipped} existing event(s) on first registration`);
}

function readTarget() {
  try {
    return fs.readFileSync(targetPath(), "utf8").trim();
  } catch {
    return "";
  }
}

function saveTarget(userId) {
  if (!userId) return;
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(targetPath(), `${userId}\n`, { mode: 0o600 });
  fs.chmodSync(targetPath(), 0o600);
}

function renderQr(url) {
  qrcode.generate(url, { small: true }, (qr) => {
    process.stdout.write(`\nScan this QR code in WeChat:\n\n${qr}\n${url}\n\n`);
  });
}

function makeBot(cfg, render) {
  return new WeChatBot({
    storage: "file",
    storageDir: cfg.storageDir,
    logLevel: "info",
    botAgent: `yi-wechat/${VERSION}`,
    loginCallbacks: {
      onQrUrl: (url) => {
        if (render) renderQr(url);
        else log(`scan this QR URL with WeChat: ${url}`);
      },
      onScanned: () => log("QR scanned; confirm on the phone"),
      onExpired: () => log("QR expired; requesting a new one"),
      onVerifyCode: async (isRetry) => {
        if (!process.stdin.isTTY) return "";
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const prefix = isRetry ? "Code mismatch, enter the code again: " : "Pairing code shown on the phone: ";
        const answer = await rl.question(prefix);
        rl.close();
        return answer.trim();
      },
    },
  });
}

function describeEvent(event) {
  const data = event && typeof event.data === "object" && event.data ? event.data : {};
  return {
    text: typeof data.text === "string" && data.text.trim() ? data.text : "",
    output: typeof data.output === "string" ? data.output : "",
    status: typeof data.status === "string" ? data.status : "",
  };
}

function sessionForUser(userId) {
  const hash = crypto.createHash("sha256").update(`yi-wechat:${userId}`).digest("hex");
  const variant = ((Number.parseInt(hash[16], 16) & 0x3) | 0x8).toString(16);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function makeWechatEvent(cfg, msg) {
  const text = flatten(msg.text || "");
  return {
    id: randomId(),
    source: cfg.source,
    types: [cfg.incomingType],
    time: utcNow(),
    data: {
      text: text || `[${msg.type}]`,
      raw_text: msg.text || "",
      user_id: msg.userId || "",
      message_id: msg.messageId || "",
      content_type: msg.type || "text",
      session: msg.userId ? sessionForUser(msg.userId) : null,
    },
  };
}

async function forwardLoop(cfg, bot, state) {
  while (!state.stopped) {
    let event;
    try {
      event = await consumerNext(cfg, cfg.pollTimeout);
    } catch (error) {
      if (state.stopped) break;
      log(`poll failed: ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      continue;
    }
    if (!event) continue;
    const id = String(event.id || "");
    if (!id) continue;

    const details = describeEvent(event);
    const text = details.text || details.output;
    if (!text) {
      log(`event ${id.slice(0, 8)} has no text; skipping`);
      await ack(cfg, id);
      continue;
    }
    const target = cfg.target || state.target || readTarget();
    if (!target) {
      log(`event ${id.slice(0, 8)}: no WeChat target yet (message the bot once or set target)`);
      await ack(cfg, id);
      continue;
    }
    const message = `${cfg.prefix || ""}${text}`;
    if (cfg.dryRun) {
      log(`dry-run: would send to ${target}: ${flatten(message)}`);
      await ack(cfg, id);
      continue;
    }
    try {
      await bot.send(target, message);
      log(`forwarded ${id.slice(0, 8)} to ${target}`);
      await ack(cfg, id);
    } catch (error) {
      if (error instanceof NoContextError) {
        log(`cannot send to ${target}: no context token (the user must message the bot first)`);
      } else if (error instanceof ApiError) {
        log(`cannot send to ${target}: ${error.message}${error.isSendRejected ? " (send rejected)" : ""}`);
      } else {
        log(`cannot send to ${target}: ${error.message}`);
      }
      await ack(cfg, id);
    }
  }
}

async function runDaemon(cfg) {
  const state = { stopped: false, target: readTarget() };
  let botRef = null;
  const stop = () => {
    if (state.stopped) return;
    state.stopped = true;
    log("stopping");
    try {
      botRef?.stop();
    } catch {
      // ignore
    }
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  const created = await register(cfg);
  if (created) await drainHistory(cfg);

  if (cfg.dryRun) {
    log(`${VERSION} (dry-run), consumer ${cfg.consumer} -> ${cfg.bus.base}`);
    await forwardLoop(cfg, null, state);
    log("stopped");
    return 0;
  }

  const credentials = path.join(cfg.storageDir, "credentials.json");
  if (!fs.existsSync(credentials)) {
    log(`no WeChat credentials in ${cfg.storageDir}; run 'yi-wechat login' first`);
    return 1;
  }

  const bot = makeBot(cfg, true);
  botRef = bot;
  bot.onMessage(async (msg) => {
    try {
      if (msg.userId) {
        state.target = msg.userId;
        saveTarget(msg.userId);
      }
      const event = makeWechatEvent(cfg, msg);
      if (await publish(cfg, event)) {
        log(`published ${cfg.incomingType} from ${msg.userId}`);
      } else {
        log(`cannot publish incoming message from ${msg.userId}`);
      }

      const text = flatten(msg.text || "");
      if (cfg.triggerType && msg.type === "text" && text) {
        const trigger = {
          id: randomId(),
          source: cfg.source,
          types: [cfg.triggerType],
          time: utcNow(),
          data: {
            text,
            user_id: msg.userId || "",
            message_id: msg.messageId || "",
            via: "wechat",
            session: msg.userId ? sessionForUser(msg.userId) : null,
          },
        };
        if (await publish(cfg, trigger)) {
          log(`published ${cfg.triggerType} from ${msg.userId}`);
        } else {
          log(`cannot publish ${cfg.triggerType} from ${msg.userId}`);
        }
      }
    } catch (error) {
      log(`incoming handler failed: ${error.message}`);
    }
  });

  try {
    const creds = await bot.login();
    log(`logged in as ${creds.accountId || "?"} (${creds.userId || "?"})`);
  } catch (error) {
    log(`login failed: ${error.message}`);
    return 1;
  }

  const loop = forwardLoop(cfg, bot, state);
  log(`${VERSION}, consumer ${cfg.consumer} -> ${cfg.bus.base}`);
  try {
    await bot.start();
  } catch (error) {
    if (!state.stopped) log(`wechat loop failed: ${error.message}`);
  }
  state.stopped = true;
  await loop.catch(() => {});
  log("stopped");
  return 0;
}

async function runLogin(cfg, force) {
  if (!process.stdin.isTTY) {
    log("login needs a terminal for the QR code; run it over ssh");
  }
  const bot = makeBot(cfg, true);
  try {
    const creds = await bot.login({ force });
    log(`logged in as ${creds.accountId || "?"} (${creds.userId || "?"})`);
    log(`credentials saved under ${cfg.storageDir}`);
    return 0;
  } catch (error) {
    if (error instanceof AuthError) log(`login failed: ${error.message}`);
    else log(`login failed: ${error.message}`);
    return 1;
  }
}

class LineReader {
  constructor() {
    this.buffer = "";
    this.lines = [];
    this.waiters = [];
    this.ended = false;
    this.active = false;
    this.onData = (chunk) => this.feed(chunk);
    this.onEnd = () => {
      this.ended = true;
      this.flushBuffer();
      this.wake();
    };
    this.resume();
  }

  resume() {
    if (this.active) return;
    this.active = true;
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", this.onData);
    process.stdin.on("end", this.onEnd);
    process.stdin.resume();
  }

  pause() {
    if (!this.active) return;
    this.active = false;
    process.stdin.off("data", this.onData);
    process.stdin.off("end", this.onEnd);
    process.stdin.pause();
  }

  feed(chunk) {
    this.buffer += chunk;
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) return;
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      this.push(line);
    }
  }

  push(line) {
    if (this.waiters.length) this.waiters.shift()(line);
    else this.lines.push(line);
  }

  flushBuffer() {
    if (this.buffer.length) {
      const line = this.buffer.replace(/\r$/, "");
      this.buffer = "";
      this.push(line);
    }
  }

  wake() {
    while (this.waiters.length) this.waiters.shift()(null);
  }

  async read() {
    if (this.lines.length) return this.lines.shift();
    if (this.ended) return null;
    return await new Promise((resolve) => this.waiters.push(resolve));
  }
}

async function readAnswer(input, prompt, fallback) {
  process.stdout.write(`${prompt} [${fallback}]: `);
  const line = await input.read();
  if (line === null) return fallback;
  const answer = line.trim();
  return answer || fallback;
}

async function readSecret(input, prompt, hasValue) {
  if (!process.stdin.isTTY) {
    process.stdout.write(`${prompt}: `);
    const line = await input.read();
    if (line === null) return null;
    return line.trim() || null;
  }
  process.stdout.write(`${prompt}${hasValue ? " [已设置,回车保留]" : ""}: `);
  input.pause();
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let value = "";
  await new Promise((resolve) => {
    const onData = (buffer) => {
      for (const char of buffer.toString()) {
        if (char === "\r" || char === "\n") {
          process.stdin.off("data", onData);
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdout.write("\n");
          input.resume();
          resolve();
          return;
        }
        if (char === "\u0003") {
          process.stdin.off("data", onData);
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdout.write("\n");
          input.resume();
          resolve();
          return;
        }
        if (char === "\u007f" || char === "\b") {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write("\b \b");
          }
          continue;
        }
        value += char;
        process.stdout.write("*");
      }
    };
    process.stdin.on("data", onData);
  });
  return value || null;
}

function writeBusConfig(scheme, host, port, token) {
  const text = [
    "# ~/.config/yi/bus.conf -- Yi bus connection (shared)",
    "# Written by yi-wechat init; keep it private (0600).",
    "",
    `scheme = ${scheme}`,
    `host = ${host}`,
    `port = ${port}`,
    `token = ${token}`,
    "",
  ].join("\n");
  writeAtomic(busConfigPath(), text, 0o600);
}

function writeToolConfig(cfg, values) {
  const lines = [
    "# ~/.config/yi/wechat.conf -- yi-wechat",
    "# Bus address and token live in ~/.config/yi/bus.conf.",
    "",
    `consumer = ${values.consumer}`,
    `types = ${values.types}`,
    "patterns = ",
    `source = ${values.source}`,
    `incoming_type = ${values.incomingType}`,
    `trigger_type = ${values.triggerType}`,
    `target = ${values.target}`,
    `storage_dir = ${values.storageDir}`,
    `prefix = ${values.prefix}`,
    `poll_timeout = ${cfg.pollTimeout}`,
    `skip_history = ${cfg.skipHistory ? "true" : "false"}`,
    `dry_run = ${cfg.dryRun ? "true" : "false"}`,
    "",
  ];
  writeAtomic(toolConfigPath(), lines.join("\n"), 0o600);
}

async function runCommand(argv, options = {}) {
  const { spawn } = await import("node:child_process");
  return await new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: options.stdio || "inherit" });
    child.on("error", () => resolve(127));
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function deployService(cfg) {
  const source = fs.realpathSync(process.execPath);
  const target = path.join(os.homedir(), ".local", "bin", "yi-wechat");
  if (path.basename(source) === "bun") {
    log("running from source; install the binary with `make install` first");
    return false;
  }
  let sameBinary = false;
  try {
    sameBinary = fs.realpathSync(target) === source;
  } catch {
    sameBinary = false;
  }
  if (!sameBinary) {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
    fs.copyFileSync(source, `${target}.tmp.${process.pid}`);
    fs.chmodSync(`${target}.tmp.${process.pid}`, 0o755);
    fs.renameSync(`${target}.tmp.${process.pid}`, target);
    log(`installed binary to ${target}`);
  }
  const unit = [
    "[Unit]",
    "Description=Yi WeChat bridge (agent.omp -> WeChat)",
    "Documentation=https://github.com/gresces/Yi-Tools/blob/main/tools/yi-wechat/README.md",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${target}`,
    "Restart=on-failure",
    "RestartSec=15s",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  const unitPath = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "systemd", "user", "yi-wechat.service");
  writeAtomic(unitPath, unit, 0o644);
  log(`wrote ${unitPath}`);
  for (const argv of [
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "enable", "yi-wechat.service"],
    ["systemctl", "--user", "restart", "yi-wechat.service"],
  ]) {
    const status = await runCommand(argv);
    if (status !== 0) {
      log(`${argv.join(" ")} failed (exit ${status})`);
      log("check the service with: journalctl --user -u yi-wechat");
      return false;
    }
  }
  log("service enabled and started");
  return true;
}

async function runInit() {
  const cfg = new Config();
  try {
    cfg.load(cfg.path, false);
  } catch (error) {
    log(error.message);
    log("continuing with defaults");
    cfg.applyDefaults();
  }
  const values = readIni(busConfigPath(), false);
  let scheme = values.scheme || "http";
  let host = values.host || "127.0.0.1";
  let port = values.port || "9092";
  let token = values.token || "";

  const input = new LineReader();
  try {
    scheme = await readAnswer(input, "协议 scheme", scheme);
    host = await readAnswer(input, "主机 host", host);
    for (;;) {
      const raw = await readAnswer(input, "端口 port", port);
      const number = Number.parseInt(raw, 10);
      if (Number.isFinite(number) && number >= 1 && number <= 65535) {
        port = String(number);
        break;
      }
      log("端口必须在 1..65535");
    }
    const secret = await readSecret(input, "令牌 token", Boolean(token));
    if (secret) token = secret;

    const bus = new Bus();
    bus.base = `${scheme}://${host}:${port}`.replace(/\/+$/, "");
    bus.token = token;
    try {
      const probe = await bus.request("GET", "/healthz", undefined, 3000);
      if (probe.status === 200) log("ok");
      else log("健康检查失败,继续保存");
    } catch {
      log("健康检查失败,继续保存");
    }
    writeBusConfig(scheme, host, port, token);
    log(`wrote ${busConfigPath()}`);

    const consumer = await readAnswer(input, "消费者名称 consumer", cfg.consumer);
    const types = await readAnswer(input, "订阅类型 types", cfg.types.join(","));
    const target = await readAnswer(input, "默认微信 target(可空)", cfg.target || "");
    const storageDir = await readAnswer(input, "凭据目录 storage_dir", cfg.storageDir);
    const incomingType = await readAnswer(input, "收到微信消息的类型 incoming_type", cfg.incomingType);
    const triggerType = await readAnswer(input, "触发 omp 的类型 trigger_type(可空)", cfg.triggerType);
    const prefix = await readAnswer(input, "转发前缀 prefix", cfg.prefix);

    writeToolConfig(cfg, { consumer, types, source: cfg.source, incomingType, triggerType, target, storageDir, prefix });
    log(`wrote ${toolConfigPath()}`);

    const answer = (await readAnswer(input, "部署为 systemd user 服务? (y/N)", "N")).toLowerCase();
    if (["y", "yes", "是"].includes(answer)) {
      if (!(await deployService(cfg))) return 1;
    } else {
      log("下一步: systemctl --user enable --now yi-wechat");
    }
    return 0;
  } finally {
    input.pause();
  }
}

function printCheck(cfg, loaded) {
  const token = cfg.bus.token ? "***" : "(none)";
  const creds = path.join(cfg.storageDir, "credentials.json");
  console.log(`url          = ${cfg.bus.base}`);
  console.log(`token        = ${token}`);
  console.log(`consumer     = ${cfg.consumer}`);
  console.log(`types        = ${cfg.types.join(",") || "(none)"}`);
  console.log(`patterns     = ${cfg.patterns.join(",") || "(none)"}`);
  console.log(`source       = ${cfg.source}`);
  console.log(`incoming     = ${cfg.incomingType}`);
  console.log(`trigger      = ${cfg.triggerType || "(disabled)"}`);
  console.log(`target       = ${cfg.target || "(last sender)"}`);
  console.log(`storage_dir  = ${cfg.storageDir}`);
  console.log(`credentials  = ${fs.existsSync(creds) ? "present" : "missing (run login)"}`);
  console.log(`prefix       = ${JSON.stringify(cfg.prefix)}`);
  console.log(`poll_timeout = ${cfg.pollTimeout}`);
  console.log(`skip_history = ${cfg.skipHistory}`);
  console.log(`dry_run      = ${cfg.dryRun}`);
  console.log(`config       = ${cfg.path}${loaded ? "" : " (defaults, missing)"}`);
}

function usage() {
  console.log(`yi-wechat ${VERSION} - forward Yi agent.omp events to WeChat and publish incoming messages

Usage: yi-wechat [options]
       yi-wechat init
       yi-wechat login [--force]

Commands:
  init                write bus.conf and wechat.conf, optionally install a systemd user service
  login               QR login; credentials are stored under storage_dir

Options:
  -c, --config PATH   config file (default ~/.config/yi/wechat.conf)
      --check         print the effective config and exit
  -V, --version       print version and exit
  -h, --help          print this help and exit
`);
}

async function main(argv) {
  let command = "run";
  let configPath = null;
  let check = false;
  let force = false;

  for (let index = 0; index < argv.length; index++) {
    const item = argv[index];
    if (item === "-h" || item === "--help") {
      usage();
      return 0;
    }
    if (item === "-V" || item === "--version") {
      console.log(`yi-wechat ${VERSION}`);
      return 0;
    }
    if (item === "--check") check = true;
    else if (item === "--force") force = true;
    else if (item === "init") command = "init";
    else if (item === "login") command = "login";
    else if (item === "-c" || item === "--config") {
      if (index + 1 >= argv.length) {
        fail("--config needs a value");
        return 2;
      }
      configPath = argv[++index];
    } else {
      fail(`unknown option ${item}`);
      return 2;
    }
  }

  if (command === "init") return await runInit();

  const cfg = new Config();
  if (configPath) cfg.path = configPath;
  const loaded = fs.existsSync(cfg.path);
  try {
    cfg.load(cfg.path, !(check && !loaded));
  } catch (error) {
    fail(error.message);
    return 1;
  }

  if (check) {
    printCheck(cfg, loaded);
    return 0;
  }
  if (command === "login") return await runLogin(cfg, force);
  return await runDaemon(cfg);
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((error) => {
    fail(error?.message || String(error));
    process.exit(1);
  });
