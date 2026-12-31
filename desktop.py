import os
import socket
import sys
import threading
import time
from pathlib import Path

# Always run from the DevTrack root folder so .env and database/ resolve properly
BASE_DIR = Path(__file__).resolve().parent
os.chdir(BASE_DIR)

# pythonw.exe sets stdout/stderr to None, which crashes Flask/Socket.IO logging
if sys.stdout is None or sys.stderr is None:
    log_path = BASE_DIR / "desktop.log"
    log_file = open(log_path, "a", encoding="utf-8", buffering=1)
    if sys.stdout is None:
        sys.stdout = log_file
    if sys.stderr is None:
        sys.stderr = log_file

import webview
from backend.app import app, socketio

HOST = "127.0.0.1"
PORT = 5000
URL = f"http://{HOST}:{PORT}"


def wait_for_server(host: str, port: int, timeout: float = 15.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.settimeout(0.25)
            if sock.connect_ex((host, port)) == 0:
                return True
        time.sleep(0.1)
    return False


def start_server():
    socketio.run(
        app,
        host=HOST,
        port=PORT,
        debug=False,
        use_reloader=False,
        allow_unsafe_werkzeug=True,
    )


if __name__ == "__main__":
    if not wait_for_server(HOST, PORT, timeout=0.5):
        server_thread = threading.Thread(target=start_server, daemon=True)
        server_thread.start()

        if not wait_for_server(HOST, PORT, timeout=15.0):
            raise RuntimeError(
                f"DevTrack server did not start on {URL}. Check desktop.log for details."
            )

    webview.create_window(
    "DevTrack Studio",
    url=URL,
    width=1280,
    height=800,
    min_size=(480, 520),  # <-- change this line
    resizable=True,
)
    webview.start()