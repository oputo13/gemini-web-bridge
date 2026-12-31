#!/usr/bin/env python3
"""
Gemini Web Bridge v1.2.0 — 跨平台 CLI 派单客户端（macOS / Windows / Linux）

用法示例：
  python3 dispatch.py --show-token
  python3 dispatch.py --health
  python3 dispatch.py --prompt "帮我起草一份..." --out outputs/result.md
  python3 dispatch.py --image --prompt "极简白色陶瓷咖啡杯" --image-dir outputs/imgs
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional
from urllib.parse import urlparse

# 统一标准流为 UTF-8，避免 Windows 终端编码报错
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(encoding="utf-8")
        except Exception:
            pass

DEFAULT_BRIDGE_URL = "http://127.0.0.1:18765"
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
PROJECT_ROOT = Path(__file__).resolve().parent
SERVER_SCRIPT = PROJECT_ROOT / "bridge_server.py"
TOKEN_FILE = PROJECT_ROOT / ".bridge_token"
LOG_FILE = PROJECT_ROOT / "bridge.log"

# 强制绕过系统 HTTP/HTTPS 代理，避免本地回环请求被代理软件劫持
_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def load_token() -> str:
    env_tok = (os.environ.get("GEMINI_BRIDGE_TOKEN") or "").strip()
    if env_tok:
        return env_tok
    if TOKEN_FILE.exists():
        return TOKEN_FILE.read_text(encoding="utf-8").strip()
    return ""


def is_loopback_url(url: str) -> bool:
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    return parsed.scheme == "http" and host in LOOPBACK_HOSTS


def http_json(
    url: str,
    payload: Optional[Dict[str, Any]] = None,
    timeout: float = 10.0,
    token: str = "",
) -> Dict[str, Any]:
    data = None
    headers = {"Accept": "application/json"}
    if token:
        headers["X-Bridge-Token"] = token
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(
        url,
        data=data,
        headers=headers,
        method="POST" if data is not None else "GET",
    )
    try:
        with _NO_PROXY_OPENER.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        body = ""
        try:
            body = exc.read().decode("utf-8", errors="replace").strip()
        except Exception:
            pass
        raise RuntimeError(f"HTTP {exc.code}: {body or exc.reason}") from exc


def ensure_server_running(bridge_url: str, autostart: bool = True) -> Dict[str, Any]:
    if not is_loopback_url(bridge_url):
        raise RuntimeError(f"安全限制：仅允许连接本机回环地址，拒绝 {bridge_url}")

    token = load_token()
    if token:
        try:
            return http_json(f"{bridge_url}/health", timeout=3.0, token=token)
        except Exception:
            pass

    if not autostart:
        raise RuntimeError(f"桥接服务未运行或 Token 不可用：{bridge_url}（请先启动 bridge_server.py）")

    parsed = urlparse(bridge_url)
    port = parsed.port or 18765
    host = parsed.hostname or "127.0.0.1"

    LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
    log_fp = open(LOG_FILE, "ab")
    cmd = [sys.executable, str(SERVER_SCRIPT), "--host", host, "--port", str(port)]
    popen_kwargs: Dict[str, Any] = {
        "stdout": log_fp,
        "stderr": log_fp,
        "stdin": subprocess.DEVNULL,
    }
    if os.name == "nt":
        popen_kwargs["creationflags"] = (
            getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        )
    else:
        popen_kwargs["start_new_session"] = True

    subprocess.Popen(cmd, **popen_kwargs)

    for _ in range(30):
        time.sleep(0.2)
        token = load_token()
        if not token:
            continue
        try:
            return http_json(f"{bridge_url}/health", timeout=2.0, token=token)
        except Exception:
            continue
    raise RuntimeError(f"自动启动桥接服务失败，请查看日志：{LOG_FILE}")


def wait_for_extension(bridge_url: str, token: str, wait_sec: float = 35.0) -> Dict[str, Any]:
    deadline = time.time() + wait_sec
    last_health: Dict[str, Any] = {}
    while True:
        last_health = http_json(f"{bridge_url}/health", timeout=3.0, token=token)
        if last_health.get("extension_online"):
            return last_health
        if time.time() >= deadline:
            return last_health
        time.sleep(1.0)


def dispatch_task(
    prompt: str,
    bridge_url: str = DEFAULT_BRIDGE_URL,
    output_path: Optional[str] = None,
    image_dir: Optional[str] = None,
    mode: str = "chat",
    model: str = "",
    strict_model: bool = False,
    new_chat: bool = True,
    timeout_sec: int = 300,
    tag: str = "",
    autostart: bool = True,
    require_extension_online: bool = True,
) -> Dict[str, Any]:
    bridge_url = bridge_url.rstrip("/")
    ensure_server_running(bridge_url, autostart=autostart)
    token = load_token()
    if not token:
        raise RuntimeError(f"未找到本地鉴权 Token：{TOKEN_FILE}")

    if require_extension_online:
        health = wait_for_extension(bridge_url, token=token, wait_sec=35.0)
        if not health.get("extension_online"):
            raise RuntimeError(
                "Chrome 扩展未在线。请确认：\n"
                "1) 已在 Chrome 打开 chrome://extensions 并加载 extension/ 目录；\n"
                "2) 已在扩展弹窗粘贴配对 Token（运行 dispatch.py --show-token 获取）；\n"
                "3) 已打开任意一个已登录的 https://gemini.google.com/ 标签页。"
            )

    out_resolved = str(Path(output_path).expanduser().resolve()) if output_path else None
    img_dir_resolved = str(Path(image_dir).expanduser().resolve()) if image_dir else None
    job = http_json(
        f"{bridge_url}/jobs",
        payload={
            "prompt": prompt,
            "output_path": out_resolved,
            "image_dir": img_dir_resolved,
            "mode": mode,
            "model": model,
            "strict_model": strict_model,
            "new_chat": new_chat,
            "timeout_sec": timeout_sec,
            "tag": tag,
        },
        timeout=10.0,
        token=token,
    )
    job_id = job["job_id"]
    submit_ts = time.time()
    # 排队时间不计入执行超时：从 started_ts 起算，排队最长等待 10 分钟
    queue_deadline = submit_ts + 600
    run_deadline: Optional[float] = None

    while True:
        meta = http_json(f"{bridge_url}/jobs/{job_id}", timeout=5.0, token=token)
        status = meta.get("status")
        if status in ("done", "error"):
            meta["elapsed_sec"] = round(time.time() - submit_ts, 1)
            return meta
        if status == "running" and run_deadline is None:
            started_ts = float(meta.get("started_ts") or time.time())
            run_deadline = started_ts + timeout_sec + 30
        now = time.time()
        if (run_deadline is not None and now >= run_deadline) or (run_deadline is None and now >= queue_deadline):
            try:
                http_json(f"{bridge_url}/jobs/{job_id}/cancel", payload={}, timeout=5.0, token=token)
            except Exception:
                pass
            raise TimeoutError(f"等待任务 {job_id} 超时（>{timeout_sec}s）")
        time.sleep(1.0)


def main() -> int:
    parser = argparse.ArgumentParser(description="向本地 Chrome Gemini 网页端派发任务并原子落盘")
    parser.add_argument("--bridge-url", default=DEFAULT_BRIDGE_URL, help=f"桥接服务地址，默认 {DEFAULT_BRIDGE_URL}")
    parser.add_argument("--health", action="store_true", help="检查桥接服务与 Chrome 扩展在线状态")
    parser.add_argument("--show-token", action="store_true", help="打印本地配对 Token（用于 Chrome 扩展首次配对）")
    parser.add_argument("--prompt", default="", help="直接传入提示词文本")
    parser.add_argument("--prompt-file", default="", help="从文件读取提示词文本")
    parser.add_argument("--out", default="", help="结果落盘路径（默认落在 jobs/<job_id>/result.md）")
    parser.add_argument("--image-dir", default="", help="生成图片落盘目录（默认落在 jobs/<job_id>/images/）")
    parser.add_argument("--mode", choices=["chat", "image"], default="chat", help="chat=普通对话(/app)，image=专用生图界面(/image)")
    parser.add_argument("--image", action="store_true", help="快捷方式，等同于 --mode image")
    parser.add_argument("--model", default="", help="可选：期望切换的模型关键词（如 Pro / Thinking / Neon）")
    parser.add_argument("--strict-model", action="store_true", help="若未匹配到指定模型则报错停止")
    parser.add_argument("--reuse-chat", action="store_true", help="复用当前会话（默认新建干净对话）")
    parser.add_argument("--timeout", type=int, default=300, help="执行超时秒数（30–900），默认 300")
    parser.add_argument("--tag", default="", help="任务标签（方便追溯）")
    parser.add_argument("--no-autostart", action="store_true", help="不自动拉起本地 bridge_server.py")
    parser.add_argument("--print-text", action="store_true", help="完成后直接把结果正文打印到 stdout")
    args = parser.parse_args()

    try:
        if args.show_token:
            ensure_server_running(args.bridge_url.rstrip("/"), autostart=not args.no_autostart)
            tok = load_token()
            if not tok:
                sys.stderr.write("未找到 Token。\n")
                return 1
            print(tok)
            return 0

        if args.health:
            health = ensure_server_running(args.bridge_url.rstrip("/"), autostart=not args.no_autostart)
            print(json.dumps(health, ensure_ascii=False, indent=2))
            return 0 if health.get("extension_online") else 2

        prompt = args.prompt
        if args.prompt_file:
            prompt = Path(args.prompt_file).expanduser().read_text(encoding="utf-8")
        elif not prompt and not sys.stdin.isatty():
            prompt = sys.stdin.read()

        if not prompt.strip():
            sys.stderr.write("错误：请通过 --prompt、--prompt-file 或 stdin 提供任务内容。\n")
            return 1

        mode = "image" if args.image else args.mode
        meta = dispatch_task(
            prompt=prompt,
            bridge_url=args.bridge_url,
            output_path=args.out or None,
            image_dir=args.image_dir or None,
            mode=mode,
            model=args.model,
            strict_model=args.strict_model,
            new_chat=not args.reuse_chat,
            timeout_sec=args.timeout,
            tag=args.tag,
            autostart=not args.no_autostart,
        )

        if args.print_text and meta.get("status") == "done":
            print(Path(meta["output_path"]).read_text(encoding="utf-8"))
        else:
            summary = {
                "status": meta.get("status"),
                "job_id": meta.get("job_id"),
                "output_path": meta.get("output_path"),
                "image_paths": meta.get("image_paths", []),
                "result_chars": meta.get("result_chars", 0),
                "model_used": meta.get("model_used", ""),
                "elapsed_sec": meta.get("elapsed_sec", 0),
                "chat_url": meta.get("chat_url", ""),
                "warning": meta.get("warning", ""),
                "error": meta.get("error", ""),
            }
            print(json.dumps(summary, ensure_ascii=False, indent=2))

        return 0 if meta.get("status") == "done" else 1
    except Exception as exc:
        sys.stderr.write(f"执行失败：{exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
