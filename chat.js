import { createLarkChannel } from "@larksuite/channel";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { fileURLToPath } from "url";
import path from "path";
import fs from "fs";
import {
  DATA_DIR,
  CHAT_CWD,
  loadConfig,
  createTaskLogger,
  resolveClaudeCmd,
  decodeChildText,
  recordChatBotMsgSession,
  getSessionIdByMsgId,
  getChatDirectives,
  setChatModel,
  setChatStreamEndAt,
  getMaxConcurrent,
  getLoadingBannerImg,
  getSessionTtlMs,
} from "./common.js";

const appLog = createTaskLogger("app");

const FILES_DIR = path.join(DATA_DIR, "files");
fs.mkdirSync(FILES_DIR, { recursive: true });

const config = loadConfig();
if (!config.appId || !config.appSecret) {
  appLog.error(
    "缺少飞书应用配置，请先执行: larkpilot config set appId <appId> appSecret <appSecret>",
  );
  process.exit(1);
}

const channel = createLarkChannel({
  appId: config.appId,
  appSecret: config.appSecret,
  // SDK swallows stream/API failures internally (e.g. "[stream] update
  // failed" after feishu closes a 10min-old card) and only reports them
  // here — route them into our log file so they leave a trace
  logger: {
    error: (...args) => appLog.error("lark:", ...args),
    warn: (...args) => appLog.log("lark warn:", ...args),
    info: (...args) => appLog.log("lark info:", ...args),
    debug: (...args) => appLog.log("lark debug:", ...args),
    trace: (...args) => appLog.log("lark trace:", ...args),
  },
  // default per-chat pipeline serializes handlers (next message waits for
  // the previous one); disable it — concurrency is governed by our own
  // session lock + global slot instead
  chatQueue: { enabled: false },
  // watchdog above the SDK's internal ping: probes the connection, forces a
  // reconnect when it looks stuck; when even that fails, hand recovery to
  // `larkpilot chat restart` — its stop kills this very process (pid file)
  // and its start brings up a fresh one. run via node + index.js directly:
  // the daemon's PATH does not reliably reach the npm bin dir
  keepalive: {
    enabled: true,
    onUnrecoverable: (err) => {
      appLog.error("keepalive unrecoverable, restarting bot:", err);
      const child = spawn(
        process.execPath,
        [
          fileURLToPath(new URL("./index.js", import.meta.url)),
          "chat",
          "restart",
        ],
        { detached: true, stdio: "ignore", windowsHide: true },
      );
      child.unref();
    },
  },
});

// ---- sessions ----
// json (chat-session.json) holds only EXECUTED session ids: { [chatId+senderId]: [{ sessionId, expiresAt, round }] }
// fresh unused ids live in memory (pendingSessions), one per key max,
// get consumed before spawn and land in json when claude closes
const SESSION_FILE = path.join(DATA_DIR, "chat-session.json");
// a reply may still pin a session this long after its expiry — claude keeps
// the session resumable on disk well past the app TTL
const REPLY_SESSION_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_MAX_PER_KEY = 20;

function loadSessions() {
  try {
    const raw = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8"));
    // strip legacy `used` field
    for (const list of Object.values(raw)) {
      for (const e of list) delete e.used;
    }
    return raw;
  } catch {
    return {};
  }
}
const sessionStore = loadSessions();
const pendingSessions = new Map(); // key -> { sessionId, expiresAt } (unused)

function saveSessions() {
  fs.writeFileSync(SESSION_FILE, JSON.stringify(sessionStore, null, 2));
}

// register a fresh unused session in memory; existing pending is left untouched
function newSession(key) {
  if (pendingSessions.has(key)) return pendingSessions.get(key);
  const entry = {
    sessionId: randomUUID(),
    expiresAt: Date.now() + getSessionTtlMs(),
  };
  pendingSessions.set(key, entry);
  return entry;
}

// pending (unused) wins; else latest non-expired json entry; else new pending
function getOrCreateSession(key) {
  const pending = pendingSessions.get(key);
  if (pending && pending.expiresAt > Date.now()) return pending;
  const list = sessionStore[key] ?? [];
  const latest = list.reduce(
    (a, b) => (!a || b.expiresAt > a.expiresAt ? b : a),
    null,
  );
  if (latest && latest.expiresAt > Date.now()) return latest;
  return newSession(key);
}

// record an executed session: renew expiry, dedupe, cap at SESSION_MAX_PER_KEY
// onlyExisting: renew only a session already under this key — never adopt a
// foreign one (reply-pinned run keeps the session owned by its original key)
function persistSession(key, entry, onlyExisting = false) {
  const list = sessionStore[key] ?? [];
  const known = list.some((e) => e.sessionId === entry.sessionId);
  if (onlyExisting && !known) return;
  entry.expiresAt = Date.now() + getSessionTtlMs();
  if (!known) list.push(entry);
  sessionStore[key] = list
    .sort((a, b) => a.expiresAt - b.expiresAt)
    .slice(-SESSION_MAX_PER_KEY);
  saveSessions();
}

// ---- task queue: global FIFO, per-session exclusive; concurrency cap is
// config key max_concurrent (default 2, read fresh via getMaxConcurrent) ----
let runningCount = 0;
const runningSessions = new Set();
const taskQueue = []; // FIFO: { sessionKey, run }

function tryDispatch() {
  while (runningCount < getMaxConcurrent()) {
    // earliest task whose session is idle; session-blocked tasks stay put —
    // later independent tasks overtake them (pure FIFO would stall a slot
    // behind a task that physically cannot run yet)
    const idx = taskQueue.findIndex((t) => !runningSessions.has(t.sessionKey));
    if (idx === -1) return;
    const [task] = taskQueue.splice(idx, 1);
    runningSessions.add(task.sessionKey);
    runningCount++;
    task.run();
  }
}

function completeTask(sessionKey) {
  runningSessions.delete(sessionKey);
  runningCount--;
  tryDispatch();
}

// ---- CrossMark abort: messageId -> live task entry ----
// entry: { cancelled: boolean, child: ChildProcess | null, task: queue task, msg }
// registered when a message becomes a task (queued or running), removed in
// processMessage's finally (or by the reaction handler for queued cancels)
const activeTasks = new Map();

// shell:true makes `child` a cmd.exe wrapper — child.kill() only kills the
// shell and leaves claude orphaned; /T takes the whole tree (cmd + claude
// node + its children), /F forces termination
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
  });
}

// register a task on the activeTasks map and route it through the queue:
// run right away when a slot is free and the session is idle; queue with an
// immediate notice otherwise
async function submitTask(msg, sessionKey, run) {
  // per-chat switches (config key chat_<chatId>, JSON {prompt, disabled,
  // model}): disabled chats get an immediate offline notice and never queue;
  // a configured prompt rides on msg into the claude prompt (appended at the
  // end — the head must stay free for the /effort-<level> prefix); model
  // rides on msg into the claude --model flag
  const { disabled, chatPrompt, chatModel, streamEndAt } = getChatDirectives(
    msg.chatId,
  );
  if (disabled) {
    await channel.reply(msg, { markdown: "助手已下线..." });
    return;
  }
  if (chatPrompt) msg.chatPrompt = chatPrompt;
  if (chatModel) msg.chatModel = chatModel;
  msg.streamEndAt = streamEndAt;
  const task = { sessionKey, run };
  activeTasks.set(msg.messageId, { cancelled: false, child: null, task, msg });
  if (
    taskQueue.length > 0 ||
    runningCount >= getMaxConcurrent() ||
    runningSessions.has(sessionKey)
  ) {
    taskQueue.push(task);
    await channel.reply(msg, {
      markdown: `⏳ 已加入队列（前面还有 ${taskQueue.length - 1} 个）…`,
    });
    return;
  }
  runningSessions.add(sessionKey);
  runningCount++;
  task.run();
}

// /effort-<level> prefix on a prompt maps to the --effort flag
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];

// token counts in the result footer: 1234 -> "1.23K", 1200000 -> "1.2M",
// 3000000000 -> "3B"; trailing zeros trimmed, <1000 stays plain
function fmtTokens(n) {
  if (n >= 1e9) return fmtTokens.trim(n / 1e9) + "B";
  if (n >= 1e6) return fmtTokens.trim(n / 1e6) + "M";
  if (n >= 1e3) return fmtTokens.trim(n / 1e3) + "K";
  return String(n);
}
fmtTokens.trim = (v) =>
  v
    .toFixed(2)
    .replace(/(\.\d*?)0+$/, "$1")
    .replace(/\.$/, "");

function runClaudeStream(
  prompt,
  sessionKey,
  session,
  ctl,
  log,
  task = null,
  forced = false,
  model = null,
) {
  log.log("claude prompt:", prompt);
  // parse before any session bookkeeping: an invalid level aborts the run
  // without touching session state; the rejected promise rides the caller's
  // existing error path (card flushes the message, task completes)
  // default effort when the prompt carries no /effort-<level> prefix
  let effort = "medium";
  const effortMatch = prompt.match(/^\/effort-(\S+)\s/);
  if (effortMatch) {
    effort = effortMatch[1];
    if (!EFFORT_LEVELS.includes(effort)) {
      return Promise.reject(
        new Error(
          `无效的 effort 级别 ${effort}，可选值：${EFFORT_LEVELS.join(" | ")}`,
        ),
      );
    }
    // strip the prefix: it's a command for us, not content for claude
    prompt = prompt.slice(effortMatch[0].length);
  }
  // session is resolved once by the caller (processMessage) — the same
  // object flows into the prompt, the db mapping, and this run
  const seedNew = pendingSessions.get(sessionKey) === session;
  if (seedNew)
    pendingSessions.delete(sessionKey); // consumed before spawn
  // renew expiry before the run: a mid-run crash/restart must not let the
  // session lapse; the close-time persist below still lands the final renewal.
  // forced passes onlyExisting so a borrowed session is renewed only under
  // its owning key, never adopted into this one
  else persistSession(sessionKey, session, forced);
  return new Promise((resolve, reject) => {
    // single command string (no args array + shell:true) to avoid Node's
    // DEP0190 warning; every part is a static flag, a uuid, or a whitelisted
    // effort level — the prompt still goes via stdin
    const cmd =
      `"${resolveClaudeCmd()}" --print --output-format stream-json --verbose ` +
      "--include-partial-messages --permission-mode bypassPermissions " +
      `--effort ${effort} ` +
      // per-chat model override (config chat_<chatId> "model" field); a
      // static model name from our own config table — same trust level as
      // the effort whitelist above
      (model ? `--model ${model} ` : "") +
      // unused id: seed a new session with --session-id;
      // executed id: continue it with --resume
      (seedNew ? "--session-id " : "--resume ") +
      session.sessionId;
    const child = spawn(cmd, {
      cwd: CHAT_CWD,
      shell: true,
      // no console window flash on Windows
      windowsHide: true,
    });
    if (task) {
      task.child = child;
      // CrossMark may have landed inside the dispatch call stack (before
      // this line ran); honor a cancellation that arrived that early
      if (task.cancelled) killTree(child);
    }
    const stderrChunks = [];
    let buffer = "";
    let sawContent = false;
    let sawEvent = false;
    let sawTextBlock = false;
    let resultStats = null;
    const handleLine = (line) => {
      if (!line.trim()) return;
      // console.log(line);
      let evt;
      try {
        evt = JSON.parse(line);
      } catch {
        return;
      }
      // claude is up: with stream-json it emits at least one event (hook /
      // system / init) once started, before any transcript exists on disk
      sawEvent = true;
      // final result event, kept raw for the caller to process
      if (evt.type === "result") {
        resultStats = evt;
        return;
      }
      // --include-partial-messages emits Anthropic-style stream_event
      if (evt.type !== "stream_event") return;
      const ev = evt.event;
      // a second text block (text → tool_use → text) would otherwise jam its
      // first char onto the previous block's last char — separate with \n
      if (
        ev.type === "content_block_start" &&
        ev.content_block?.type === "text"
      ) {
        if (sawTextBlock) ctl.text("\n");
        sawTextBlock = true;
      }
      if (ev.type === "content_block_delta") {
        if (ev.delta?.type === "text_delta") {
          sawContent = true;
          ctl.text(ev.delta.text);
        } else if (ev.delta?.type === "thinking_delta") {
          sawContent = true;
          ctl.thinking(ev.delta.thinking);
        }
      }
    };
    child.stdout.on("data", (d) => {
      buffer += d;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) handleLine(line);
    });
    child.stderr.on("data", (d) => stderrChunks.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (buffer.trim()) handleLine(buffer);
      // persist a seeded-new session only if claude actually started it:
      // pre-startup deaths (spawn error, flag/config parse failure) leave no
      // transcript on disk, and persisting the uuid would poison the next
      // message's --resume with "No conversation found with session ID".
      // sawEvent separates started from dead-on-arrival — API-level failures
      // after startup DO write a resumable transcript and stay persisted; a
      // CrossMark abort drops regardless (the kill can land before the
      // transcript exists). resumed sessions (seedNew false) are unaffected:
      // their transcript is on disk from the earlier run
      if (seedNew && (!sawEvent || task?.cancelled)) {
        sessionStore[sessionKey] = (sessionStore[sessionKey] ?? []).filter(
          (e) => e.sessionId !== session.sessionId,
        );
        saveSessions();
        log.log("dropped unseeded session:", session.sessionId);
      } else {
        persistSession(sessionKey, session, forced);
      }
      if (code !== 0) {
        // killed via CrossMark: report abort, skip dead-session cleanup —
        // the session itself stays valid for the next --resume
        if (task?.cancelled) return reject(new Error("已中止"));
        const stderr = decodeChildText(Buffer.concat(stderrChunks)).trim();
        // resume hit a session id whose claude-side transcript is gone:
        // drop it from the file so the next message seeds a fresh session
        // instead of retrying the same dead id until TTL
        if (stderr.includes("No conversation found with session ID")) {
          sessionStore[sessionKey] = (sessionStore[sessionKey] ?? []).filter(
            (e) => e.sessionId !== session.sessionId,
          );
          saveSessions();
          log.log("removed dead session:", session.sessionId);
        }
        return reject(new Error(stderr || `claude exited with code ${code}`));
      }
      if (!sawContent) return reject(new Error("claude returned no text"));
      resolve(resultStats);
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

async function downloadMsgResourceToFile(msg, log) {
  let filePaths = [];
  if (msg.resources) {
    for (let resource of msg.resources) {
      let resourceFilePath = path.join(FILES_DIR, resource.fileKey);
      filePaths.push(resourceFilePath);
      if (!fs.existsSync(resourceFilePath)) {
        let recourceFile = await channel.downloadResourceToFile(
          msg.messageId,
          resource.fileKey,
          resource.type,
          resourceFilePath,
        );
        log.log("download recourceFile:", recourceFile);
      }
    }
  }
  return filePaths;
}

channel.on("cardAction", async (evt) => {
  const log = createTaskLogger(`cardAction|${evt.messageId}`);
  log.log(evt);
  // a row already in chat_bot_msg_session means this card was submitted
  // before — refuse to run it twice
  if (getSessionIdByMsgId(evt.messageId)) {
    return { toast: { type: "warning", content: "重复提交" } };
  }
  let cardMsg = await channel.fetchRawMessage(evt.messageId);
  let cardContent = cardMsg[0].body?.content;
  // a card that @-mentions a user is locked to that user — anyone else
  // clicking it is rejected
  const atIds = cardContent
    ? [...cardContent.matchAll(/<at id=(ou_[^>]*)><\/at>/g)].map((m) => m[1])
    : [];
  if (atIds.length && !atIds.includes(evt.operator.openId)) {
    return { toast: { type: "warning", content: "操作无效" } };
  }
  let evtContent = `cardContent: ${cardContent}\ncardAction: ${JSON.stringify(evt.action)}`;
  // hand evtContent to claude on the clicking user's own session in this
  // chat; same queue / concurrency / abort machinery as a normal message
  const sessionKey = evt.chatId + "+" + evt.operator.openId;
  const msg = {
    messageId: evt.messageId,
    chatId: evt.chatId,
    senderId: evt.operator.openId,
    content: evtContent,
  };
  await submitTask(msg, sessionKey, () =>
    processMessage(msg, sessionKey, evtContent, [], Date.now(), log),
  );
  // mark this card as submitted; session_id "-" is a placeholder — this row
  // only flags the cardAction as seen, it maps to no claude session
  recordChatBotMsgSession(evt.messageId, "-");
  return { toast: { type: "success", content: "已提交" } };
});

channel.on("reaction", async (evt) => {
  const log = createTaskLogger(`reaction|${evt.messageId}`);
  log.log(evt);
  if (evt.action !== "added" || evt.emojiType !== "CrossMark") return;
  const entry = activeTasks.get(evt.messageId);
  if (!entry) return; // task finished or never existed
  if (entry.child) {
    // running: mark first so the close handler reports abort, then kill the
    // process tree — the card footer and session persistence ride the
    // existing close path
    entry.cancelled = true;
    killTree(entry.child);
    log.log(`aborting task, pid=${entry.child.pid}`);
    // await channel.reply(entry.msg, { markdown: "⏹ 已停止任务" });
  } else {
    // queued: remove from the queue before it spawns; idx === -1 means it
    // was just dispatched (child not yet set) — the spawn-time cancelled
    // check in runClaudeStream covers that race
    const idx = taskQueue.indexOf(entry.task);
    if (idx === -1) return;
    taskQueue.splice(idx, 1);
    activeTasks.delete(evt.messageId);
    log.log("cancelled queued task");
    await channel.reply(entry.msg, { markdown: "⏹ 已取消排队" });
  }
});

channel.on("message", async (msg) => {
  // task-scoped logger: every line prefixed `time|messageId| `
  const log = createTaskLogger(`chat|${msg.messageId}`);
  const receivedAt = Date.now();
  log.log("received:", msg);
  const sessionKey = msg.chatId + "+" + msg.senderId;

  // "/model <model>" persists the chat-level model override (config key
  // chat_<chatId>, "model" field) — applies to EVERYONE in this chat from
  // the next message on
  const modelMatch = msg.content.trim().match(/^\/model\s+(\S+)\s*$/);
  if (modelMatch) {
    setChatModel(msg.chatId, modelMatch[1]);
    await channel.reply(msg, {
      markdown: `✅ 该群聊的模型已设为 \`${modelMatch[1]}\`，下一条消息起全群生效`,
    });
    return;
  }

  // "/stream_end_at_enable" / "/stream_end_at_disable" persist the chat-level
  // stream_end_at toggle (config key chat_<chatId>, "stream_end_at" field) —
  // whether the asker gets a standalone @-mention when a run finishes
  const streamEndAtMatch = msg.content
    .trim()
    .match(/^\/stream_end_at_(enable|disable)\s*$/);
  if (streamEndAtMatch) {
    const enabled = streamEndAtMatch[1] === "enable";
    setChatStreamEndAt(msg.chatId, enabled);
    await channel.reply(msg, {
      markdown: `✅ 该群聊已${enabled ? "开启" : "关闭"}执行结束 @ 提醒，下一条消息起生效`,
    });
    return;
  }

  // "/session-new" alone arms a fresh session for the next message;
  // "/session-new <question>" arms one and runs the question on it right
  // away — strip the command and fall through to the normal message path.
  // the flag keeps the explicit command winning over a reply-pinned session
  let armedPending = false;
  const sessionNewMatch = msg.content
    .trim()
    .match(/^\/session-new(?:\s+([\s\S]*\S))?\s*$/);
  if (sessionNewMatch) {
    const entry = newSession(sessionKey);
    if (!sessionNewMatch[1]) {
      await channel.reply(msg, {
        markdown: `✅ 已创建新会话 \`${entry.sessionId}\`，下一条消息生效`,
      });
      return;
    }
    msg.content = sessionNewMatch[1];
    armedPending = true;
  }

  let receivedMsgContent = msg.content;
  if (msg.rawContentType === "interactive") {
    let rawMessage = await channel.fetchRawMessage(msg.messageId);
    log.log("interactiveRawMessage:", rawMessage);
    receivedMsgContent = rawMessage[0].body?.content;
  }
  let resourceFilePaths = await downloadMsgResourceToFile(msg, log);

  // a reply to a bot card means "continue that card's conversation": pin
  // the run to the mapped session and skip quoting the card text. the
  // session is looked up across all users — a group member may reply to a
  // card the bot sent to someone else. the pin is one-shot: an armed
  // pending session stays armed, so later messages still open the new one.
  // anything else — no mapping, session unknown/expired >7d/still running,
  // or an armed /session-new — falls back to quoting the replied-to content
  let replySession = null;
  if (msg.replyToMessageId && !armedPending) {
    const replySessionId = getSessionIdByMsgId(msg.replyToMessageId);
    replySession =
      Object.values(sessionStore)
        .flat()
        .find(
          (e) =>
            e.sessionId === replySessionId &&
            e.expiresAt > Date.now() - REPLY_SESSION_GRACE_MS,
        ) ?? null;
  }
  if (msg.replyToMessageId && !replySession) {
    let replyToMessage = await channel.fetchMessage(msg.replyToMessageId);
    log.log("replyToMessage:", replyToMessage);
    resourceFilePaths.push(
      ...(await downloadMsgResourceToFile(replyToMessage, log)),
    );
    if (replyToMessage.rawContentType === "interactive") {
      let replyToRawMessage = await channel.fetchRawMessage(
        msg.replyToMessageId,
      );
      log.log("replyToInteractiveRawMessage:", replyToRawMessage);
      let replyToRawContent = replyToRawMessage[0].body?.content;
      receivedMsgContent =
        "```\n" + replyToRawContent + "\n```\n\n---\n\n" + msg.content;
    } else {
      receivedMsgContent = replyToMessage.content + "\n\n---\n\n" + msg.content;
    }
  }

  // log.log("resourceFilePaths:", resourceFilePaths);

  // queue non-empty (preserve FIFO), no free slot, or session busy -> queue
  // with an immediate notice; otherwise run right away
  await submitTask(msg, sessionKey, () =>
    processMessage(
      msg,
      sessionKey,
      receivedMsgContent,
      resourceFilePaths,
      receivedAt,
      log,
      replySession,
    ),
  );
});

async function processMessage(
  msg,
  sessionKey,
  receivedMsgContent,
  resourceFilePaths,
  receivedAt,
  log,
  forcedSession = null,
) {
  try {
    // the activeTasks entry registered by the message handler; null for
    // direct runClaudeStream callers (none today) — abort is simply inert
    const task = activeTasks.get(msg.messageId) ?? null;
    // resolve the session once up front: it feeds the prompt, the db
    // message->session mapping, and the claude run itself. a reply-pinned
    // session (bot card) wins; everything else resolves pending/store
    const session = forcedSession ?? getOrCreateSession(sessionKey);
    // round: how many times this session has been used, this run included —
    // incremented BEFORE the banner pick so heavy kicks in from the 4th use
    // on. rides the session object into chat-session.json via the
    // persistSession calls in runClaudeStream; legacy entries start at 0
    session.round = (session.round ?? 0) + 1;
    // a borrowed (reply-pinned) session lives under its owner's key:
    // persistSession refuses to adopt it under this key (onlyExisting), so
    // its round bump would never be written by that path — flush to disk now
    if (forcedSession) saveSessions();
    // loading banner (config lark_stream_loading_banner_img): image pinned on
    // top of every card of this run while claude works, stripped by each
    // card's finalizing flush. picked once per run — rollover cards reuse it
    const bannerImg = getLoadingBannerImg(session.round);
    const banner = bannerImg ? `![LARKPILOT_LOADING](${bannerImg})\n\n` : "";
    // feishu closes a streaming card 10min after creation; roll over to a
    // fresh card every 9min30s. The switch is timer-driven, not output-driven
    // — claude can run silent for a long stretch, and a delta-triggered check
    // would fire too late and write to an already-closed card.
    const CARD_TTL_MS = 9 * 60 * 1000 + 30 * 1000;
    // roll a card over early at 29000 chars — safely below the SDK's own
    // 30000-element split, so our rollover always fires first
    const CARD_MAX_CHARS = 29000;

    // per-card content: answer + thinking both reset at rollover — a fresh
    // card carries only content not yet shown, never a replay of the old one
    let answer = "";
    let live = null; // active card renderer; deltas route here, null = no card
    let closeCard = null; // current card's rollover trigger, set by its producer
    let done = false; // footer flushed, stream finished
    // newest card's message id across the whole run — reply target of the
    // stream_end_at @-notice once claude finishes
    let lastCardMessageId = null;

    const ctl = {
      text(t) {
        answer += t;
        // card full: finalize it with everything so far (this delta rides
        // along in the flush) and let the next delta open a fresh card
        if (answer.length > CARD_MAX_CHARS) {
          closeCard?.("rollover");
          return;
        }
        needCard();
        live?.onText();
      },
      thinking(t) {
        needCard();
        live?.onThinking(t);
      },
    };

    // claude runs once across all cards; result is normalized so it never
    // rejects. started right away — deltas arriving before a card is live
    // just buffer in `answer` until the producer picks them up
    let settled = null;
    const startClaude = () =>
      (settled ??= runClaudeStream(
        "**用户输入**\n" +
          receivedMsgContent +
          "\n\n**系统提示**" +
          (msg.chatPrompt ? `\n${msg.chatPrompt}` : "") +
          (resourceFilePaths?.length > 0
            ? "\n相关文件地址：" + resourceFilePaths
            : "") +
          `\n> 来自群聊(id:${msg.chatId})中的用户(id:${msg.senderId})，当前会话(id:${session.sessionId})`,
        sessionKey,
        session,
        ctl,
        log,
        task,
        forcedSession != null,
        msg.chatModel,
      ).then(
        (stats) => ({ ok: true, stats }),
        (err) => ({ ok: false, err }),
      ));

    // cards open lazily: the head card anchors the reply, later ones only
    // when something actually needs to render — the first delta after a
    // rollover, or the footer when claude finishes cardless. `live`/`opening`
    // keep it idempotent: at most one card being opened or active at a time
    let opening = false;
    function needCard() {
      if (live || opening) return;
      opening = true;
      runCard()
        .catch((e) => log.error("card stream failed:", e))
        .finally(() => (opening = false));
    }

    async function runCard() {
      await channel.stream(
        msg.chatId,
        {
          markdown: async (c) => {
            // map this card's message to the run's session, so a reply to
            // any card (rollover included) can find back its conversation
            recordChatBotMsgSession(c.messageId, session.sessionId);
            lastCardMessageId = c.messageId;
            // card content model: answer + (optional) live thinking appended.
            // thinking stays visible until the first non-thinking output,
            // then gets wiped and replaced by the answer.
            let thinking = "";
            let showingThinking = false;
            const push = (p) =>
              // fire-and-forget: catch so a failed card update can't become
              // an unhandled rejection and kill the process
              p.catch((e) => log.error("update failed:", e));
            // throttle window from config (per-card hot read); missing or
            // non-numeric lark_stream_throttle_ms falls back to 200ms
            const throttleMs =
              Number(loadConfig().lark_stream_throttle_ms) || 200;
            // throttle: at most one card update per throttleMs; content arriving
            // inside the window replaces the pending one and is sent when it
            // reopens. send() never awaits — handleLine stays fully synchronous
            let lastSentAt = 0;
            let pendingContent = null;
            let trailingTimer = null;
            const send = (content) => {
              // the banner rides every throttled update — flush omits it, so
              // the image disappears when the card is finalized (rollover /
              // claude end / failure)
              content = banner + content;
              if (trailingTimer) {
                pendingContent = content;
                return;
              }
              const wait = throttleMs - (Date.now() - lastSentAt);
              if (wait <= 0) {
                lastSentAt = Date.now();
                push(c.setContent(content));
              } else {
                pendingContent = content;
                trailingTimer = setTimeout(() => {
                  trailingTimer = null;
                  lastSentAt = Date.now();
                  push(c.setContent(pendingContent));
                  pendingContent = null;
                }, wait);
              }
            };
            // final update: cancel any pending throttle timer so a stale
            // thinking snapshot can't land after the closing content
            const flush = (content) => {
              if (trailingTimer) {
                clearTimeout(trailingTimer);
                trailingTimer = null;
                pendingContent = null;
              }
              lastSentAt = Date.now();
              push(c.setContent(content));
            };
            live = {
              onText() {
                if (showingThinking) {
                  // first real output: wipe thinking, answer takes its place
                  showingThinking = false;
                  thinking = "";
                }
                send(answer);
              },
              onThinking(t) {
                thinking += t;
                // keep only the tail — card content has practical length limits
                if (thinking.length > 1000) thinking = thinking.slice(-1000);
                showingThinking = true;
                // re-render the full thinking buffer as a quote block each time
                // (deltas can split anywhere, per-line prefixing needs the whole text)
                const quoted = thinking
                  .split("\n")
                  .map((l) => "> " + l)
                  .join("\n");
                send((answer ? answer + "\n\n" : "") + quoted);
              },
            };
            // render whatever piled up while the card was being opened; with
            // a banner configured, send right away even with nothing piled
            // up yet so the card shows the loading image from the moment it
            // opens
            if (banner || answer) send(answer);
            // card lifetime: rollover (TTL timer or content overflow) vs
            // claude result, whichever first
            let rollover;
            const expired = new Promise((r) => (rollover = r));
            closeCard = rollover; // ctl.text requests closure on overflow
            const timer = setTimeout(() => rollover("rollover"), CARD_TTL_MS);
            const result = await Promise.race([startClaude(), expired]);
            clearTimeout(timer);
            closeCard = null;
            live = null;
            if (result === "rollover") {
              // finalize this card with its plain answer; the next card
              // starts empty — content already shown is never replayed
              flush(answer);
              // odd ``` count = claude is mid-code-block: the next card
              // reopens the fence so the rest of the code still renders
              // as code instead of leaking out into markdown
              answer = (answer.match(/```/g) ?? []).length % 2 ? "```\n" : "";
              return;
            }
            if (result.ok) {
              const stats = result.stats;
              log.log(`claude result : ${JSON.stringify(stats)}`);
              if (stats) {
                const [model, usage = {}] = Object.entries(
                  stats.model_usage_since_last_result ?? {},
                )[0] ?? ["unknown"];
                const inputTokens = usage.inputTokens ?? 0;
                const cacheReadInputTokens = usage.cacheReadInputTokens ?? 0;
                const durMs = Date.now() - receivedAt;
                const dur =
                  durMs >= 1000
                    ? (durMs / 1000).toFixed(1) + "s"
                    : durMs + "ms";
                const inTotal = inputTokens + cacheReadInputTokens;
                const cachePct =
                  inTotal > 0
                    ? ((cacheReadInputTokens / inTotal) * 100).toFixed(2) + "%"
                    : "0%";
                flush(
                  answer +
                    `\n\n---\n\n\`${model}\` · 输入 ${fmtTokens(inTotal)}（缓存率 ${cachePct}）· 输出 ${fmtTokens(usage.outputTokens ?? 0)} · 耗时 ${dur}`,
                );
                // stream_end_at (chat config, default on): a standalone
                // @-mention of the asker after a normal finish only —
                // abort, failure, and the stats-less fallback flush their
                // own footer, no ping; anchored to the newest card;
                // fire-and-forget like push — a failed notice must not
                // kill the card stream. no card ever opened -> no target,
                // skip
                if (msg.streamEndAt && lastCardMessageId) {
                  channel
                    .send(
                      msg.chatId,
                      { markdown: `<at id=${msg.senderId}></at>` },
                      { replyTo: lastCardMessageId },
                    )
                    .catch((e) => log.error("stream_end_at send failed:", e));
                }
              } else {
                flush(answer + "\n\n⚠️ 程序异常退出");
              }
            } else if (task?.cancelled) {
              flush(answer + "\n\n⏹ 已中止");
            } else {
              log.error("claude failed:", result.err);
              flush(
                answer +
                  "\n\n⚠️ claude 调用失败:\n\n```\n" +
                  String(result.err.message || result.err).slice(0, 1000) +
                  "\n```",
              );
            }
            done = true;
          },
        },
        {
          replyTo: msg.messageId,
          resolveMentionsInText: true,
        },
      );
    }

    needCard(); // head card anchors the reply ("Thinking...")
    await startClaude();
    // claude finished with no live card (rollover gap): open the final
    // card just for the footer
    if (!done && !live) needCard();
  } catch (err) {
    log.error("stream failed:", err);
  } finally {
    activeTasks.delete(msg.messageId);
    completeTask(sessionKey);
  }
}

appLog.log("bot starting");
await channel.connect();
appLog.log("bot connected");
