#!/usr/bin/env python3
"""
Gemini Web Bridge v1.2.0 — 极简单站点本地 HTTP 桥接服务端

安全与设计原则：
1. 仅允许监听回环地址（127.0.0.1 / localhost），零第三方依赖（纯 Python 3 标准库）。
2. 首次启动生成仅本人可读（0600）的随机 Token（.bridge_token），所有接口强制校验 X-Bridge-Token 与 Host 头。
3. 所有拒绝/错误响应强制关闭连接（Connection: close），杜绝 HTTP/1.1 请求走私。
4. 默认仅允许落盘至 jobs/ 与 outputs/，额外目录需通过 --allow-output-root 或环境变量显式授权，严禁覆盖源码文件。
"""

from __future__ import annotations

import argparse
import base64
import hmac
import json
import os
import secrets
import sys
import threading
import time
import uuid
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, urlparse

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 18765
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
MAX_BODY_BYTES = 25 * 1024 * 1024  # 25 MB（兼容多张高清图片回传）
MAX_QUEUE_SIZE = 50
MIN_TIMEOUT_SEC = 30
MAX_TIMEOUT_SEC = 900

PROJECT_ROOT = Path(__file__).resolve().parent
JOBS_DIR = PROJECT_ROOT / "jobs"
OUTPUTS_DIR = PROJECT_ROOT / "outputs"
TOKEN_FILE = PROJECT_ROOT / ".bridge_token"

# 严禁被输出路径覆盖的程序自身文件/目录
PROTECTED_PATHS = [
    (PROJECT_ROOT / "bridge_server.py").resolve(),
    (PROJECT_ROOT / "dispatch.py").resolve(),
    (PROJECT_ROOT / "start_bridge.sh").resolve(),
    (PROJECT_ROOT / "README.md").resolve(),
    (PROJECT_ROOT / "LICENSE").resolve(),
    (PROJECT_ROOT / ".gitignore").resolve(),
    (PROJECT_ROOT / ".bridge_token").resolve(),
    (PROJECT_ROOT / "extension").resolve(),
]


def now_ts() -> float:
    return time.time()


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def ensure_token(token_path: Path) -> str:
    """读取环境变量或本地 0600 Token 文件；首次启动自动生成随机 Token。"""
    env_tok = (os.environ.get("GEMINI_BRIDGE_TOKEN") or "").strip()
    if env_tok:
        return env_tok

    if token_path.exists():
        tok = token_path.read_text(encoding="utf-8").strip()
        if tok:
            return tok

    tok = secrets.token_urlsafe(32)
    token_path.parent.mkdir(parents=True, exist_ok=True)
    # 以仅本人可读权限创建 Token 文件
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    fd = os.open(str(token_path), flags, 0o600)
    try:
        os.write(fd, (tok + "\n").encode("utf-8"))
    finally:
        os.close(fd)
    try:
        os.chmod(token_path, 0o600)
    except OSError:
        pass
    return tok


def is_subpath(candidate: Path, parent: Path) -> bool:
    try:
        candidate.relative_to(parent)
        return True
    except ValueError:
        return False


def validate_safe_output_path(
    raw_path: Optional[str],
    fallback: Path,
    allowed_roots: List[Path],
) -> Path:
    """校验输出路径必须在显式允许的目录内，且严禁指向程序自身源码或配置。"""
    candidate = Path(raw_path).expanduser().resolve() if raw_path else fallback.resolve()

    for protected in PROTECTED_PATHS:
        if candidate == protected or is_subpath(candidate, protected):
            raise ValueError(f"output_path_hits_protected_source: {candidate}")

    for root in allowed_roots:
        if is_subpath(candidate, root):
            return candidate

    raise ValueError(
        f"output_path_outside_allowed_roots: {candidate} "
        f"(allowed: {', '.join(str(r) for r in allowed_roots)})"
    )


def atomic_write_text(path: Path, content: str) -> None:
    """原子写文本文件，避免调用方读到半截内容。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".tmp.{os.getpid()}.{threading.get_ident()}")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, path)


def atomic_write_bytes(path: Path, data: bytes) -> None:
    """原子写二进制文件（用于图片落盘）。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".tmp.{os.getpid()}.{threading.get_ident()}")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def atomic_write_json(path: Path, data: Any) -> None:
    atomic_write_text(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


class JobStore:
    """线程安全的任务队列与状态存储（同时实时落盘到 jobs/<job_id>/）。"""

    def __init__(
        self,
        jobs_dir: Path,
        allowed_roots: List[Path],
        max_concurrency: int = 2,
        dispatch_interval_sec: float = 3.0,
    ) -> None:
        self.jobs_dir = jobs_dir.resolve()
        self.jobs_dir.mkdir(parents=True, exist_ok=True)
        self.allowed_roots = [r.resolve() for r in allowed_roots]
        self.max_concurrency = max(1, min(2, int(max_concurrency)))
        self.dispatch_interval_sec = max(0.0, float(dispatch_interval_sec))
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._jobs: Dict[str, Dict[str, Any]] = {}
        self._queue: List[str] = []
        self._last_heartbeat: float = 0.0
        self._last_dispatch_ts: float = 0.0
        self._ext_info: Dict[str, Any] = {}
        self._load_recent_jobs()

    def _load_recent_jobs(self) -> None:
        for meta_path in sorted(self.jobs_dir.glob("*/meta.json"))[-50:]:
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
                job_id = meta.get("job_id")
                if not job_id:
                    continue
                if meta.get("status") in ("queued", "running"):
                    meta["status"] = "error"
                    meta["error"] = "bridge_server_restarted"
                    meta["updated_at"] = now_iso()
                    atomic_write_json(meta_path, meta)
                self._jobs[job_id] = meta
            except Exception:
                continue

    def _job_dir(self, job_id: str) -> Path:
        return self.jobs_dir / job_id

    def _save_meta(self, meta: Dict[str, Any]) -> None:
        atomic_write_json(self._job_dir(meta["job_id"]) / "meta.json", meta)

    def create_job(
        self,
        prompt: str,
        output_path: Optional[str] = None,
        image_dir: Optional[str] = None,
        mode: str = "chat",
        model: str = "",
        new_chat: bool = True,
        timeout_sec: int = 300,
        strict_model: bool = False,
        tag: str = "",
    ) -> Dict[str, Any]:
        safe_timeout = max(MIN_TIMEOUT_SEC, min(MAX_TIMEOUT_SEC, int(timeout_sec)))
        job_id = f"{datetime.now().strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
        job_dir = self._job_dir(job_id)

        result_file = job_dir / "result.md"
        images_dir = job_dir / "images"
        safe_output = validate_safe_output_path(output_path, result_file, self.allowed_roots)
        safe_image_dir = validate_safe_output_path(image_dir, images_dir, self.allowed_roots)

        with self._cond:
            if len(self._queue) >= MAX_QUEUE_SIZE:
                raise OverflowError(f"queue_full (max={MAX_QUEUE_SIZE})")
            # 并发安全：禁止多个活跃任务写入同一外部 output_path，避免后完成者静默覆盖前者
            if output_path:
                out_str = str(safe_output)
                for j in self._jobs.values():
                    if j.get("status") in ("queued", "running") and j.get("output_path") == out_str:
                        raise ValueError(f"output_path_conflict_with_active_job: {j['job_id']} ({out_str})")

            job_dir.mkdir(parents=True, exist_ok=True)
            prompt_file = job_dir / "prompt.md"
            atomic_write_text(prompt_file, prompt)

            meta: Dict[str, Any] = {
                "job_id": job_id,
                "status": "queued",
                "mode": "image" if mode == "image" else "chat",
                "tag": tag,
                "model": model,
                "strict_model": bool(strict_model),
                "new_chat": bool(new_chat),
                "timeout_sec": safe_timeout,
                "prompt_chars": len(prompt),
                "prompt_file": str(prompt_file),
                "result_file": str(result_file),
                "output_path": str(safe_output),
                "image_dir": str(safe_image_dir),
                "image_paths": [],
                "created_at": now_iso(),
                "created_ts": now_ts(),
                "started_at": None,
                "finished_at": None,
                "updated_at": now_iso(),
                "result_chars": 0,
                "chat_url": "",
                "model_used": "",
                "warning": "",
                "error": "",
            }
            self._jobs[job_id] = meta
            self._queue.append(job_id)
            self._save_meta(meta)
            self._cond.notify_all()
            return dict(meta)

    def heartbeat(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            self._last_heartbeat = now_ts()
            active_ids = payload.get("active_job_ids")
            if not isinstance(active_ids, list):
                single = str(payload.get("active_job_id") or "").strip()
                active_ids = [single] if single else []
            self._ext_info = {
                "version": payload.get("version", ""),
                "gemini_tabs": payload.get("gemini_tabs", 0),
                "active_job_id": active_ids[0] if active_ids else "",
                "active_job_ids": active_ids,
                "last_seen": now_iso(),
            }
            return self.health_locked()

    def health_locked(self) -> Dict[str, Any]:
        age = (now_ts() - self._last_heartbeat) if self._last_heartbeat > 0 else None
        online = age is not None and age <= 45.0
        running = [j["job_id"] for j in self._jobs.values() if j["status"] == "running"]
        return {
            "ok": True,
            "server_time": now_iso(),
            "extension_online": online,
            "extension_last_seen_sec": round(age, 1) if age is not None else None,
            "extension": self._ext_info,
            "max_concurrency": self.max_concurrency,
            "queued_count": len(self._queue),
            "running_jobs": running,
            "allowed_output_roots": [str(r) for r in self.allowed_roots],
        }

    def health(self) -> Dict[str, Any]:
        with self._lock:
            return self.health_locked()

    def poll_next_job(self, wait_sec: float = 0.0) -> Optional[Dict[str, Any]]:
        deadline = now_ts() + max(0.0, min(wait_sec, 25.0))
        with self._cond:
            self._last_heartbeat = now_ts()
            while True:
                self._expire_stale_running_locked()
                running_jobs = [j for j in self._jobs.values() if j["status"] == "running"]
                running_count = len(running_jobs)
                has_running_image = any(j.get("mode") == "image" for j in running_jobs)
                since_last_dispatch = now_ts() - self._last_dispatch_ts

                if running_count < self.max_concurrency and self._queue:
                    # 同账号错峰保护：连续领单至少间隔 dispatch_interval_sec，避免双槽同毫秒触发发送
                    if self._last_dispatch_ts > 0 and since_last_dispatch < self.dispatch_interval_sec:
                        remaining = min(deadline - now_ts(), self.dispatch_interval_sec - since_last_dispatch)
                        if remaining <= 0:
                            return None
                        self._cond.wait(timeout=remaining)
                        continue

                    # 挑选队列中第一个满足约束的任务（生图任务强制串行）
                    picked_idx = None
                    for idx, qid in enumerate(self._queue):
                        qmeta = self._jobs.get(qid)
                        if not qmeta or qmeta["status"] != "queued":
                            picked_idx = idx
                            break
                        if qmeta.get("mode") == "image" and has_running_image:
                            continue
                        picked_idx = idx
                        break

                    if picked_idx is not None:
                        job_id = self._queue.pop(picked_idx)
                        meta = self._jobs.get(job_id)
                        if meta and meta["status"] == "queued":
                            meta["status"] = "running"
                            meta["started_at"] = now_iso()
                            meta["started_ts"] = now_ts()
                            meta["updated_at"] = now_iso()
                            self._last_dispatch_ts = now_ts()
                            self._save_meta(meta)
                            prompt_text = Path(meta["prompt_file"]).read_text(encoding="utf-8")
                            return {
                                "job_id": job_id,
                                "prompt": prompt_text,
                                "mode": meta.get("mode", "chat"),
                                "model": meta["model"],
                                "strict_model": meta["strict_model"],
                                "new_chat": meta["new_chat"],
                                "timeout_sec": meta["timeout_sec"],
                            }
                        continue

                remaining = deadline - now_ts()
                if remaining <= 0:
                    return None
                self._cond.wait(timeout=remaining)

    def _expire_stale_running_locked(self) -> None:
        now = now_ts()
        for meta in self._jobs.values():
            if meta["status"] != "running":
                continue
            started = meta.get("started_ts") or meta.get("created_ts") or now
            limit = int(meta.get("timeout_sec") or 300) + 60
            if now - started > limit:
                meta["status"] = "error"
                meta["error"] = f"running_timeout_exceeded ({limit}s)"
                meta["finished_at"] = now_iso()
                meta["updated_at"] = now_iso()
                self._save_meta(meta)

    def complete_job(self, job_id: str, payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        with self._cond:
            self._expire_stale_running_locked()
            meta = self._jobs.get(job_id)
            if not meta:
                return None
            if meta.get("status") != "running":
                return {"_rejected_status": meta.get("status"), **meta}

            ok = bool(payload.get("ok", False))
            text = str(payload.get("text") or "")
            raw_images = payload.get("images") or []
            error = str(payload.get("error") or "")
            warning = str(payload.get("warning") or "")
            chat_url = str(payload.get("chat_url") or "")
            model_used = str(payload.get("model_used") or "").replace("\nkeyboard_arrow_down", "").strip()

            meta["chat_url"] = chat_url
            meta["model_used"] = model_used
            meta["finished_at"] = now_iso()
            meta["updated_at"] = now_iso()

            saved_images: List[str] = []
            save_errors: List[str] = []
            if ok and isinstance(raw_images, list) and raw_images:
                default_img_dir = self._job_dir(job_id) / "images"
                target_img_dir = validate_safe_output_path(
                    meta.get("image_dir"), default_img_dir, self.allowed_roots
                )
                ext_map = {
                    "image/png": ".png",
                    "image/jpeg": ".jpg",
                    "image/jpg": ".jpg",
                    "image/webp": ".webp",
                    "image/gif": ".gif",
                }
                for idx, item in enumerate(raw_images[:12], start=1):
                    if not isinstance(item, dict):
                        continue
                    b64 = item.get("base64") or ""
                    if not b64:
                        save_errors.append(f"img_{idx}: empty_base64")
                        continue
                    mime = str(item.get("mime") or "image/png").lower().split(";")[0].strip()
                    ext = ext_map.get(mime, ".png")
                    fname = f"{job_id}_img_{idx:02d}{ext}"
                    try:
                        img_bytes = base64.b64decode(b64)
                        if not img_bytes:
                            save_errors.append(f"img_{idx}: empty_bytes")
                            continue
                        job_img_path = default_img_dir / fname
                        atomic_write_bytes(job_img_path, img_bytes)
                        out_img_path = target_img_dir / fname
                        if out_img_path.resolve() != job_img_path.resolve():
                            atomic_write_bytes(out_img_path, img_bytes)
                        saved_images.append(str(out_img_path))
                    except Exception as exc:
                        save_errors.append(f"img_{idx}: {exc}")

            if save_errors:
                warning = " | ".join(filter(None, [warning, f"image_save_errors: {'; '.join(save_errors)}"]))
            meta["warning"] = warning
            meta["image_paths"] = saved_images

            is_image_mode = meta.get("mode") == "image"
            succeeded = ok and (bool(saved_images) if is_image_mode else bool(text.strip() or saved_images))

            if succeeded:
                final_text = text
                if not final_text.strip() and saved_images:
                    final_text = "\n".join(f"![generated_image_{i}]({p})" for i, p in enumerate(saved_images, 1))
                try:
                    result_path = Path(meta["result_file"])
                    out_path = validate_safe_output_path(
                        meta.get("output_path"), result_path, self.allowed_roots
                    )
                    atomic_write_text(result_path, final_text)
                    if out_path.resolve() != result_path.resolve():
                        atomic_write_text(out_path, final_text)
                    meta["status"] = "done"
                    meta["result_chars"] = len(final_text)
                    meta["error"] = ""
                except Exception as exc:
                    meta["status"] = "error"
                    meta["error"] = f"output_write_failed: {exc}"
                    atomic_write_text(self._job_dir(job_id) / "error.txt", meta["error"])
            else:
                meta["status"] = "error"
                if is_image_mode and ok and not saved_images:
                    meta["error"] = error or f"image_generation_no_image_saved: {text[:200]}"
                else:
                    meta["error"] = error or "empty_response"
                atomic_write_text(self._job_dir(job_id) / "error.txt", meta["error"])

            self._save_meta(meta)
            self._cond.notify_all()
            return dict(meta)

    def get_job(self, job_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            self._expire_stale_running_locked()
            meta = self._jobs.get(job_id)
            return dict(meta) if meta else None

    def list_jobs(self, limit: int = 20) -> List[Dict[str, Any]]:
        with self._lock:
            self._expire_stale_running_locked()
            items = sorted(
                self._jobs.values(),
                key=lambda x: x.get("created_ts", 0),
                reverse=True,
            )
            return [dict(x) for x in items[:limit]]

    def cancel_job(self, job_id: str) -> Optional[Dict[str, Any]]:
        with self._cond:
            meta = self._jobs.get(job_id)
            if not meta:
                return None
            if job_id in self._queue:
                self._queue.remove(job_id)
            if meta["status"] in ("queued", "running"):
                meta["status"] = "error"
                meta["error"] = "cancelled_by_client"
                meta["finished_at"] = now_iso()
                meta["updated_at"] = now_iso()
                self._save_meta(meta)
                self._cond.notify_all()
            return dict(meta)


class SafeThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    # Windows 上关闭地址复用，避免多进程抢绑同一端口
    allow_reuse_address = os.name != "nt"


def make_handler(
    store: JobStore,
    auth_token: str,
    port: int,
    allowed_extension_id: str = "",
):
    allowed_hosts = {
        f"127.0.0.1:{port}",
        f"localhost:{port}",
        f"[::1]:{port}",
    }

    class BridgeHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            msg = fmt % args
            if ("/ext/poll" in (self.path or "") or "/ext/heartbeat" in (self.path or "")) and " 200 " in msg:
                return
            ts = datetime.now().strftime("%H:%M:%S")
            sys.stderr.write(f"[{ts}] {self.command} {self.path} -> {msg}\n")

        def _is_valid_extension_origin(self, origin: str) -> bool:
            if not origin or origin == "null" or not origin.startswith("chrome-extension://"):
                return False
            ext_id = origin[len("chrome-extension://"):]
            if allowed_extension_id:
                return ext_id == allowed_extension_id
            return len(ext_id) == 32 and all("a" <= c <= "p" for c in ext_id)

        def _check_host_allowed(self) -> bool:
            host = (self.headers.get("Host") or "").strip().lower()
            return host in allowed_hosts

        def _check_origin_allowed(self, path: str) -> bool:
            origin = (self.headers.get("Origin") or "").strip()
            if path.startswith("/ext/"):
                # 仅 GET /ext/poll 兼容 Chrome MV3 带 host_permissions 省略 Origin 头的行为；
                # POST /ext/* 保持严格 chrome-extension:// Origin 校验，并拒绝 "null" 与任意网页 Origin
                if path == "/ext/poll" and self.command == "GET" and origin == "":
                    return True
                return self._is_valid_extension_origin(origin)
            if path.startswith("/jobs"):
                return origin == ""
            return origin == "" or self._is_valid_extension_origin(origin)

        def _check_token(self) -> bool:
            got = (self.headers.get("X-Bridge-Token") or "").strip()
            if not got:
                return False
            return hmac.compare_digest(got, auth_token)

        def _send_json(self, status: int, data: Any, force_close: bool = False) -> None:
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            should_close = force_close or int(status) >= 400
            if should_close:
                self.close_connection = True
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            if should_close:
                self.send_header("Connection", "close")
            origin = (self.headers.get("Origin") or "").strip()
            if self._is_valid_extension_origin(origin):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Bridge-Token")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self) -> Dict[str, Any]:
            raw_len = self.headers.get("Content-Length") or "0"
            try:
                length = int(raw_len)
            except ValueError:
                raise ValueError("invalid_content_length")
            if length < 0:
                raise ValueError("invalid_content_length")
            if length > MAX_BODY_BYTES:
                raise MemoryError(f"payload_too_large (max={MAX_BODY_BYTES})")
            if length == 0:
                return {}
            raw = self.rfile.read(length)
            return json.loads(raw.decode("utf-8"))

        def _enforce_security(self, path: str, require_token: bool = True) -> bool:
            if not self._check_host_allowed():
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "host_not_allowed"}, force_close=True)
                return False
            if not self._check_origin_allowed(path):
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "origin_not_allowed"}, force_close=True)
                return False
            if require_token and not self._check_token():
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "invalid_or_missing_token"}, force_close=True)
                return False
            return True

        def do_OPTIONS(self) -> None:
            path = urlparse(self.path).path.rstrip("/") or "/"
            if not self._enforce_security(path, require_token=False):
                return
            origin = (self.headers.get("Origin") or "").strip()
            self.send_response(HTTPStatus.NO_CONTENT)
            if self._is_valid_extension_origin(origin):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Bridge-Token")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            if not self._enforce_security(path, require_token=True):
                return
            qs = parse_qs(parsed.query)

            if path == "/health":
                self._send_json(HTTPStatus.OK, store.health())
                return

            if path == "/jobs":
                try:
                    limit = max(1, min(100, int((qs.get("limit") or ["20"])[0])))
                except ValueError:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_limit"})
                    return
                self._send_json(HTTPStatus.OK, {"jobs": store.list_jobs(limit=limit)})
                return

            if path.startswith("/jobs/"):
                job_id = path.split("/", 2)[2]
                meta = store.get_job(job_id)
                if not meta:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "job_not_found"})
                    return
                self._send_json(HTTPStatus.OK, meta)
                return

            if path == "/ext/poll":
                try:
                    wait_sec = float((qs.get("wait") or ["0"])[0])
                except ValueError:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_wait"})
                    return
                job = store.poll_next_job(wait_sec=wait_sec)
                self._send_json(HTTPStatus.OK, {"job": job})
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path.rstrip("/") or "/"
            if not self._enforce_security(path, require_token=True):
                return

            try:
                payload = self._read_json()
            except MemoryError as exc:
                self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": str(exc)}, force_close=True)
                return
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": f"invalid_json: {exc}"}, force_close=True)
                return

            if path == "/jobs":
                prompt = str(payload.get("prompt") or "")
                if not prompt.strip():
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "prompt_required"})
                    return
                try:
                    meta = store.create_job(
                        prompt=prompt,
                        output_path=payload.get("output_path"),
                        image_dir=payload.get("image_dir"),
                        mode=str(payload.get("mode") or "chat"),
                        model=str(payload.get("model") or ""),
                        new_chat=bool(payload.get("new_chat", True)),
                        timeout_sec=int(payload.get("timeout_sec") or 300),
                        strict_model=bool(payload.get("strict_model", False)),
                        tag=str(payload.get("tag") or ""),
                    )
                except ValueError as exc:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                    return
                except OverflowError as exc:
                    self._send_json(HTTPStatus.TOO_MANY_REQUESTS, {"error": str(exc)})
                    return
                self._send_json(HTTPStatus.CREATED, meta)
                return

            if path.startswith("/jobs/") and path.endswith("/cancel"):
                job_id = path.split("/")[2]
                meta = store.cancel_job(job_id)
                if not meta:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "job_not_found"})
                    return
                self._send_json(HTTPStatus.OK, meta)
                return

            if path == "/ext/heartbeat":
                info = store.heartbeat(payload)
                self._send_json(HTTPStatus.OK, info)
                return

            if path == "/ext/poll":
                qs = parse_qs(parsed.query)
                raw_wait = payload.get("wait") if "wait" in payload else (qs.get("wait") or ["0"])[0]
                try:
                    wait_sec = float(raw_wait)
                except (TypeError, ValueError):
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid_wait"})
                    return
                job = store.poll_next_job(wait_sec=wait_sec)
                self._send_json(HTTPStatus.OK, {"job": job})
                return

            if path.startswith("/ext/jobs/") and path.endswith("/result"):
                parts = path.split("/")
                if len(parts) < 5:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "bad_job_path"})
                    return
                job_id = parts[3]
                meta = store.complete_job(job_id, payload)
                if not meta:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": "job_not_found"})
                    return
                if "_rejected_status" in meta:
                    self._send_json(
                        HTTPStatus.CONFLICT,
                        {"ok": False, "error": f"job_not_running (status={meta['_rejected_status']})"},
                    )
                    return
                self._send_json(HTTPStatus.OK, {"ok": True, "job": meta})
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "not_found"})

    return BridgeHandler


def build_allowed_roots(jobs_dir: Path, extra_roots: List[str]) -> List[Path]:
    roots = [jobs_dir.resolve(), OUTPUTS_DIR.resolve()]
    env_roots = os.environ.get("GEMINI_BRIDGE_ALLOWED_ROOTS") or ""
    sep = ";" if os.name == "nt" else ":"
    for item in env_roots.split(sep):
        item = item.strip()
        if item:
            roots.append(Path(item).expanduser().resolve())
    for item in extra_roots:
        if item.strip():
            roots.append(Path(item).expanduser().resolve())
    # 去重保序
    uniq: List[Path] = []
    for r in roots:
        if r not in uniq:
            uniq.append(r)
    return uniq


def main() -> None:
    parser = argparse.ArgumentParser(description="Gemini Web Bridge v1.2.0 本地桥接服务")
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"仅支持回环地址，默认 {DEFAULT_HOST}")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"监听端口，默认 {DEFAULT_PORT}")
    parser.add_argument("--jobs-dir", default=str(JOBS_DIR), help="任务与结果落盘目录")
    parser.add_argument(
        "--allow-output-root",
        action="append",
        default=[],
        help="额外允许落盘的目录（可重复指定，也可通过环境变量 GEMINI_BRIDGE_ALLOWED_ROOTS 配置）",
    )
    parser.add_argument(
        "--extension-id",
        default=os.environ.get("GEMINI_BRIDGE_EXTENSION_ID", ""),
        help="可选：绑定单一 Chrome 扩展 ID（增强校验）",
    )
    parser.add_argument(
        "--max-concurrency",
        type=int,
        default=int(os.environ.get("GEMINI_BRIDGE_MAX_CONCURRENCY", "2")),
        help="最大并发槽位数（默认 2，硬上限 2，防窄屏布局与账号风控）",
    )
    parser.add_argument(
        "--dispatch-interval",
        type=float,
        default=float(os.environ.get("GEMINI_BRIDGE_DISPATCH_INTERVAL", "3.0")),
        help="连续领单最小错峰间隔秒数（默认 3.0s）",
    )
    args = parser.parse_args()

    if args.host.strip().lower() not in LOOPBACK_HOSTS:
        sys.stderr.write(f"安全限制：仅允许监听回环地址（{', '.join(sorted(LOOPBACK_HOSTS))}），拒绝 {args.host}\n")
        raise SystemExit(2)

    jobs_dir = Path(args.jobs_dir).expanduser().resolve()
    allowed_roots = build_allowed_roots(jobs_dir, args.allow_output_root)
    token = ensure_token(TOKEN_FILE)

    store = JobStore(
        jobs_dir,
        allowed_roots,
        max_concurrency=args.max_concurrency,
        dispatch_interval_sec=args.dispatch_interval,
    )
    handler = make_handler(store, token, args.port, allowed_extension_id=args.extension_id.strip())
    server = SafeThreadingHTTPServer((args.host, args.port), handler)

    sys.stderr.write(
        f"[gemini-web-bridge v1.3.0] listening on http://{args.host}:{args.port} "
        f"(concurrency={store.max_concurrency}, interval={store.dispatch_interval_sec}s, jobs={jobs_dir})\n"
    )
    sys.stderr.flush()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        sys.stderr.write("\n[gemini-web-bridge] shutting down...\n")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
