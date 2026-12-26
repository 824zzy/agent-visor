#!/usr/bin/env python3
"""
Agent Visor observer hook for Google Antigravity Desktop.

This hook is read-only and fire-and-forget: forward lifecycle, tool, question,
and turn-error events to Agent Visor's Unix socket with a short timeout, and
always return strict valid protojson stdout so Antigravity never blocks.
"""
import json
import os
import socket
import sys

SOCKET_PATH = os.environ.get("AGENT_VISOR_HOOK_SOCKET", "/tmp/agent-visor.sock")
CONNECT_TIMEOUT = 0.5
MAX_SESSION_ID_CHARS = 256
MAX_PATH_CHARS = 4096
MAX_TOOL_CHARS = 256
MAX_EVENT_CHARS = 128
MAX_MESSAGE_CHARS = 1024

ERROR_TERMINATION_REASONS = frozenset({
    "ERROR",
    "MAX_TOKEN_BUDGET_EXCEEDED",
})


def non_empty_str(value):
    if isinstance(value, str):
        trimmed = value.strip()
        if trimmed:
            return trimmed
    return None


def extract_cwd(data):
    direct = non_empty_str(data.get("cwd"))
    if direct:
        return direct[:MAX_PATH_CHARS]
    workspaces = data.get("workspacePaths")
    if isinstance(workspaces, list):
        for item in workspaces:
            candidate = non_empty_str(item)
            if candidate:
                return candidate[:MAX_PATH_CHARS]
    return None


def extract_tool_name(data):
    tool_call = data.get("toolCall")
    if isinstance(tool_call, dict):
        name = non_empty_str(tool_call.get("name"))
        if name:
            return name[:MAX_TOOL_CHARS]
    for key in ("toolName", "tool"):
        name = non_empty_str(data.get(key))
        if name:
            return name[:MAX_TOOL_CHARS]
    return None


def extract_error_message(data):
    error = data.get("error")
    direct = non_empty_str(error)
    if direct:
        return direct[:MAX_MESSAGE_CHARS]
    if isinstance(error, dict):
        nested = non_empty_str(error.get("message"))
        if nested:
            return nested[:MAX_MESSAGE_CHARS]
    return None


def normalize_termination_reason(value):
    raw = non_empty_str(value)
    if not raw:
        return ""
    upper = raw.upper()
    prefix = "EXECUTOR_TERMINATION_REASON_"
    if upper.startswith(prefix):
        return upper[len(prefix):]
    return upper


def build_event(data, event_name):
    conversation_id = non_empty_str(data.get("conversationId"))
    if not conversation_id or not event_name:
        return None

    state = {
        "agent": "antigravity",
        "session_id": conversation_id[:MAX_SESSION_ID_CHARS],
        "event": event_name[:MAX_EVENT_CHARS],
        "status": "unknown",
    }

    cwd = extract_cwd(data)
    if cwd:
        state["cwd"] = cwd

    transcript_path = non_empty_str(data.get("transcriptPath"))
    if transcript_path:
        state["session_file"] = transcript_path[:MAX_PATH_CHARS]

    if event_name == "SessionStart":
        state["status"] = "idle"
    elif event_name == "PreInvocation":
        state["status"] = "processing"
    elif event_name == "PreToolUse":
        tool_name = extract_tool_name(data)
        if tool_name == "ask_question":
            state["status"] = "waiting_for_input"
            state["tool"] = "ask_question"
        else:
            state["status"] = "running_tool"
            if tool_name:
                state["tool"] = tool_name
    elif event_name == "PostToolUse":
        state["status"] = "processing"
        tool_name = extract_tool_name(data)
        if tool_name:
            state["tool"] = tool_name
    elif event_name == "Stop":
        reason = normalize_termination_reason(data.get("terminationReason"))
        if reason in ERROR_TERMINATION_REASONS:
            state["event"] = "StopFailure"
            state["status"] = "error"
            message = extract_error_message(data)
            if message:
                state["message"] = message
        else:
            state["event"] = "Stop"
            state["status"] = "idle"

    return state


def send_event(state):
    sock = None
    try:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(CONNECT_TIMEOUT)
        sock.connect(SOCKET_PATH)
        sock.sendall(json.dumps(state).encode("utf-8"))
    except (socket.error, OSError):
        pass
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


def main():
    stdout_response = "{}"
    try:
        raw = sys.stdin.read()
        data = json.loads(raw)
        if isinstance(data, dict):
            event_name = non_empty_str(data.get("hookEventName")) or ""
            if event_name == "Stop":
                stdout_response = '{"decision":"allow"}'
            payload = build_event(data, event_name)
            if payload is not None:
                send_event(payload)
    except Exception:
        pass
    finally:
        try:
            sys.stdout.write(stdout_response + "\n")
            sys.stdout.flush()
        except OSError:
            pass
    sys.exit(0)


if __name__ == "__main__":
    main()
