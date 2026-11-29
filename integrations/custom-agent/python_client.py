"""
Zero-dependency client for the local multi-agent-memory HTTP service.

All examples below are synthetic and contain no production records.

    mem = AgentMemoryClient(agent_name="demo-agent")
    candidates = mem.search_threads("合成目录字段检查", repo_root="global")
    # The host reads relevant candidates and decides which thread to reuse.
    existing = mem.read_thread("demo-catalog", repo_root="global")
    result = mem.commit_turn(
        repo_root="global",
        thread_id="demo-catalog",
        summary_1line="完成合成目录示例的字段检查",
        domain="learning",
        spec_sections={
            "背景与目标": "使用人工合成的 DemoCatalog 演示记忆交接。",
            "最新完整方案": "从 demo_catalog 读取 item_id 与 display_name。",
            "关键规则与参数契约": "示例仅使用虚构条目，不连接真实数据库。",
            "核心文件与产物地图": "examples/demo_catalog.py（示意文件名）",
        },
        confirmed=["确认合成示例的两个字段"],
        open_next=["为合成条目补充空名称测试"],
    )
    # Inspect result["ok"] before treating a write as successful. A result with
    # error="thread_resolution_required" contains candidates for host review.
    # Set new_thread=True only after deciding this is a separate topic.

Returned memory is local, but passing it to a hosted model sends it to that
model provider. Review the data and provider policy before doing so.
"""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
import urllib.parse
from typing import Any, Dict, List, Optional


def _local_base_url(value: str) -> str:
    # Match the original spelling before URL normalization: reject numeric-IP
    # aliases, credentials, encoded hosts, paths, query strings and fragments.
    if not isinstance(value, str) or not re.fullmatch(
        r"http://(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?/?", value
    ):
        raise ValueError("Memory endpoint must be an HTTP loopback origin")
    parsed = urllib.parse.urlsplit(value)
    port = parsed.port
    if port is not None and not 1 <= port <= 65535:
        raise ValueError("Memory endpoint port is out of range")
    host = "[::1]" if parsed.hostname == "::1" else "127.0.0.1"
    return f"http://{host}" + (f":{port}" if port is not None else "")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Never forward a memory payload from the local service to another URL.
        return None


class AgentMemoryClient:
    def __init__(
        self,
        agent_name: str = "custom-python-agent",
        base_url: str = "http://127.0.0.1:8765",
        timeout: float = 2.0,
    ) -> None:
        self.agent_name = agent_name
        self.base_url = _local_base_url(base_url)
        self.timeout = timeout

    def _post(self, path: str, payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        base_url = _local_base_url(self.base_url)
        if not re.fullmatch(r"/v1/[a-z-]+", path):
            raise ValueError("Unsupported memory API path")
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            f"{base_url}{path}",
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            # Do not inherit HTTP_PROXY/HTTPS_PROXY or the process-wide opener.
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
            with opener.open(req, timeout=self.timeout) as resp:
                if not 200 <= resp.status < 300:
                    return None
                body = resp.read(2 * 1024 * 1024 + 1)
                if len(body) > 2 * 1024 * 1024:
                    return None
                return json.loads(body.decode("utf-8"))
        except (urllib.error.URLError, TimeoutError, OSError, UnicodeDecodeError, json.JSONDecodeError):
            # Fail-open: memory service outage must never break your main agent loop.
            return None

    def session_start(
        self,
        repo_root: str,
        git_branch: Optional[str] = None,
        include_protocol: bool = True,
    ) -> str:
        res = self._post(
            "/v1/session-start",
            {
                "repo_root": repo_root,
                "git_branch": git_branch,
                "include_protocol": include_protocol,
                "agent_name": self.agent_name,
            },
        )
        if res and res.get("hasContext"):
            return str(res.get("xmlContext", ""))
        return ""

    def before_turn(
        self,
        user_input: str,
        repo_root: str,
        git_branch: Optional[str] = None,
        conversation_id: str = "",
        include_progress_index: bool = True,
    ) -> str:
        res = self._post(
            "/v1/route-context",
            {
                "repo_root": repo_root,
                "git_branch": git_branch,
                "conversation_id": conversation_id,
                "user_input": user_input,
                "include_progress_index": include_progress_index,
                "dedup_prompt": bool(conversation_id),
            },
        )
        if res and res.get("hasContext"):
            return str(res.get("xmlContext", ""))
        return ""

    def lookup_fact(self, query: str, entity_hint: str = "", limit: int = 5) -> List[Dict[str, Any]]:
        res = self._post(
            "/v1/lookup",
            {"query": query, "entity_hint": entity_hint, "limit": limit},
        )
        return (res or {}).get("facts", [])

    def search_threads(
        self,
        query: str,
        repo_root: Optional[str] = None,
        git_branch: Optional[str] = None,
        conversation_id: str = "",
        thread_id: Optional[str] = None,
        touched_files: Optional[List[str]] = None,
        limit: int = 5,
    ) -> Optional[Dict[str, Any]]:
        """Return read-only candidates; the host must read before choosing an ID.

        A successful response contains query, count and threads. None indicates
        that the service could not be reached, not that no matching thread exists.
        """
        return self._post(
            "/v1/search-threads",
            {
                "repo_root": repo_root,
                "git_branch": git_branch,
                "conversation_id": conversation_id,
                "query": query,
                "thread_id": thread_id,
                "touched_files": touched_files or [],
                "limit": limit,
            },
        )

    def read_thread(
        self,
        thread_id: str,
        repo_root: Optional[str] = None,
        git_branch: Optional[str] = None,
        conversation_id: str = "",
    ) -> Optional[Dict[str, Any]]:
        """Read a complete thread in scope, without selecting or modifying it."""
        res = self._post(
            "/v1/read-thread",
            {
                "repo_root": repo_root,
                "git_branch": git_branch,
                "conversation_id": conversation_id,
                "thread_id": thread_id,
            },
        )
        return (res or {}).get("thread")

    def commit_turn(
        self,
        repo_root: str,
        thread_id: str,
        summary_1line: str,
        domain: str = "work",
        spec_sections: Optional[Dict[str, Optional[str]]] = None,
        replace_spec: bool = False,
        confirmed: Optional[List[str]] = None,
        ruled_out: Optional[List[str]] = None,
        open_next: Optional[List[str]] = None,
        touched_files: Optional[List[str]] = None,
        candidate_facts: Optional[List[Dict[str, Any]]] = None,
        git_branch: Optional[str] = None,
        conversation_id: str = "",
        new_thread: bool = False,
    ) -> Optional[Dict[str, Any]]:
        """Return the complete write result, including thread resolution errors.

        Do not treat a nonempty response as success: check result.get("ok").
        On thread_resolution_required, read candidates and let the host decide
        whether to reuse an ID or explicitly create a separate topic.
        """
        if not isinstance(new_thread, bool):
            raise TypeError("new_thread must be a boolean")
        return self._post(
            "/v1/commit",
            {
                "repo_root": repo_root or "global",
                "git_branch": git_branch,
                "agent_name": self.agent_name,
                "conversation_id": conversation_id,
                "thread_id": thread_id,
                "new_thread": new_thread,
                "domain": domain,
                "summary_1line": summary_1line,
                "spec_sections": spec_sections or {},
                "replace_spec": replace_spec,
                "touched_files": touched_files or [],
                "progress_delta": {
                    "confirmed": confirmed or [],
                    "ruled_out": ruled_out or [],
                    "open_next": open_next or [],
                },
                "candidate_facts": candidate_facts or [],
            },
        )

    def should_prompt_commit(
        self,
        repo_root: str,
        conversation_id: str,
        has_substantive_tools: bool = False,
        git_branch: Optional[str] = None,
    ) -> bool:
        res = self._post(
            "/v1/stop-check",
            {
                "repo_root": repo_root,
                "git_branch": git_branch,
                "conversation_id": conversation_id,
                "has_substantive_tools": has_substantive_tools,
            },
        )
        return bool((res or {}).get("shouldBlock", False))
