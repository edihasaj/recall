import { type RouteContext, send, parseBody } from "./context.js";
import {
  handleAgentHttpHook,
  HTTP_HOOK_EVENTS,
  type HttpHookAgent,
  type HttpHookEvent,
} from "../../hooks/http-agent.js";
import {
  handleAssistantCompletionHook,
  handlePromptHook,
  handleSessionEndHook,
  handleSessionListHook,
  handleSessionStartHook,
  handleToolHook,
} from "../../cli/hook.js";
import { noteFinishedWorkFromAnswer } from "../../hooks/answer-hook.js";

export async function handleHooksRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, db } = ctx;

  if (path.startsWith("/hook/agent/") && method === "POST") {
    const segments = path.split("/");
    const agent = segments[3];
    const event = segments[4];
    if (segments.length !== 5 || (agent !== "codex" && agent !== "claude-code")
        || !HTTP_HOOK_EVENTS.includes(event as HttpHookEvent)) {
      return send(res, 400, { error: "unsupported agent or hook event" });
    }
    const body = await parseBody(req);
    try {
      return send(res, 200, await handleAgentHttpHook(
        db, agent as HttpHookAgent, event as HttpHookEvent, body, req.headers,
      ));
    } catch (error: unknown) {
      return send(res, 400, { error: error instanceof Error ? error.message : "invalid hook" });
    }
  }

  // Hook prompt
  if (path === "/hook/prompt" && method === "POST") {
    const body = await parseBody(req);
    if (!body.text) {
      return send(res, 400, { error: "text required" });
    }
    const result = await handlePromptHook(body, {
      db,
      source: "daemon",
    });
    return send(res, 200, { ...result, transport: "daemon" });
  }

  // Hook tool
  if (path === "/hook/tool" && method === "POST") {
    const body = await parseBody(req);
    if (!body.name || typeof body.exit_code !== "number") {
      return send(res, 400, { error: "name and numeric exit_code required" });
    }
    const result = await handleToolHook(body, {
      db,
      source: "daemon",
    });
    return send(res, 200, { ...result, transport: "daemon" });
  }

  // Hook assistant completion
  if (path === "/hook/assistant" && method === "POST") {
    const body = await parseBody(req);
    if (!body.text) {
      return send(res, 400, { error: "text required" });
    }
    const result = await handleAssistantCompletionHook(body, {
      db,
      source: "daemon",
    });
    return send(res, 200, { ...result, transport: "daemon" });
  }

  // Hook session start
  if (path === "/hook/session-start" && method === "POST") {
    const body = await parseBody(req);
    if (!body.session_id || !body.agent) {
      return send(res, 400, { error: "session_id and agent required" });
    }
    const result = await handleSessionStartHook(body, {
      db,
      source: "daemon",
    });
    return send(res, 200, { ...result, transport: "daemon" });
  }

  // Hook session list part
  if (path === "/hook/session-list" && method === "POST") {
    const body = await parseBody(req);
    if (!body.session_id || typeof body.part !== "number") {
      return send(res, 400, { error: "session_id and numeric part required" });
    }
    const result = await handleSessionListHook(body, {
      db,
      source: "daemon",
    });
    return send(res, 200, { ...result, transport: "daemon" });
  }

  // Hook answer: end of a turn. The own-model check lives here, in the
  // service, where its settings are. The transcript is read here too.
  if (path === "/hook/answer" && method === "POST") {
    const body = await parseBody(req);
    if (!body.session_id) {
      return send(res, 400, { error: "session_id required" });
    }
    noteFinishedWorkFromAnswer(db, {
      session_id: body.session_id,
      agent: body.agent,
      repo: body.repo,
      repo_path: body.repo_path,
      transcript_path: body.transcript_path ?? null,
      last_assistant_message: typeof body.last_assistant_message === "string"
        ? body.last_assistant_message.slice(-20_000)
        : undefined,
    });
    return send(res, 200, { status: "ok" });
  }

  // Hook session end
  if (path === "/hook/session-end" && method === "POST") {
    const body = await parseBody(req);
    if (!body.session_id) {
      return send(res, 400, { error: "session_id required" });
    }
    const result = await handleSessionEndHook(body, {
      db,
      source: "daemon",
    });
    return send(res, 200, { ...result, transport: "daemon" });
  }

  return false;
}
