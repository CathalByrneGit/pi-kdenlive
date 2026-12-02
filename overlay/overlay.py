#!/usr/bin/env python3
"""
Kdenlive Coach highlight overlay.

A transparent, click-through, always-on-top layer (one window per monitor) that
draws glowing boxes with short labels over Kdenlive's UI. It never takes mouse
or keyboard input, so the user keeps working in Kdenlive underneath it.

The Pi extension drives it over UDP on 127.0.0.1:47123 with JSON messages:

  {"cmd": "ping"}                         -> replies {"ok": true, "pid": ..., "screens": [...]}
  {"cmd": "highlight", "space": "normalized",
   "boxes": [{"x": 0.1, "y": 0.2, "w": 0.05, "h": 0.03, "label": "Razor tool (X)"}],
   "ttl": 0}                              -> draw boxes (ttl seconds > 0 auto-clears)
  {"cmd": "clear"}                        -> remove all boxes
  {"cmd": "quit"}                         -> exit

"space" is "normalized" (0..1 fractions of the whole desktop, matching a full
desktop screenshot) or "logical" (desktop coordinates in logical pixels).
The legacy single-box form {"x","y","w","h","label","clear"} is also accepted.

Requires PyQt6 (pip install PyQt6) or PySide6.
"""
import json
import os
import signal
import socket
import sys
import threading

try:
    from PyQt6.QtCore import QObject, QRectF, Qt, QTimer, pyqtSignal as Signal
    from PyQt6.QtGui import QBrush, QColor, QFont, QFontMetrics, QPainter, QPainterPath, QPen
    from PyQt6.QtWidgets import QApplication, QWidget
except ModuleNotFoundError as pyqt_missing:  # pragma: no cover - fallback binding
    try:
        from PySide6.QtCore import QObject, QRectF, Qt, QTimer, Signal
        from PySide6.QtGui import QBrush, QColor, QFont, QFontMetrics, QPainter, QPainterPath, QPen
        from PySide6.QtWidgets import QApplication, QWidget
    except ModuleNotFoundError:
        sys.exit(f"kdenlive-coach overlay: No module named PyQt6 ({pyqt_missing}). Install it: pip install PyQt6")
except ImportError as broken:  # PyQt6 present but a system library is missing (e.g. libEGL)
    sys.exit(f"kdenlive-coach overlay: PyQt6 failed to load: {broken}")

HOST = "127.0.0.1"
PORT = int(os.environ.get("KDENLIVE_COACH_OVERLAY_PORT", "47123"))
ACCENT = QColor(os.environ.get("KDENLIVE_COACH_COLOR", "#00E5FF"))


class Bus(QObject):
    message = Signal(dict)


class ScreenOverlay(QWidget):
    """Full-screen transparent window covering exactly one monitor."""

    def __init__(self, screen, state):
        super().__init__()
        self.state = state
        self.setWindowTitle("Kdenlive Coach Overlay")
        self.setWindowFlags(
            Qt.WindowType.FramelessWindowHint
            | Qt.WindowType.WindowStaysOnTopHint
            | Qt.WindowType.Tool
            | Qt.WindowType.WindowTransparentForInput
            | Qt.WindowType.WindowDoesNotAcceptFocus
            | Qt.WindowType.X11BypassWindowManagerHint
        )
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_NoSystemBackground)
        self.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.setFocusPolicy(Qt.FocusPolicy.NoFocus)
        self.screen_ref = screen
        self.setGeometry(screen.geometry())
        self.create()
        handle = self.windowHandle()
        if handle is not None:
            handle.setScreen(screen)
        self.showFullScreen()

    def paintEvent(self, _event):
        boxes = self.state["boxes"]
        if not boxes:
            return
        origin = self.screen_ref.geometry().topLeft()
        pulse = self.state["pulse"]  # 0..1
        p = QPainter(self)
        p.setRenderHint(QPainter.RenderHint.Antialiasing)
        font = QFont("Sans", 11)
        font.setBold(True)
        p.setFont(font)
        fm = QFontMetrics(font)

        placed = []  # badge rects already drawn, so adjacent targets don't hide each other's labels
        for i, b in enumerate(boxes):
            rect = QRectF(b["x"] - origin.x(), b["y"] - origin.y(), b["w"], b["h"])
            if not rect.intersects(QRectF(self.rect())):
                continue
            pad = 3.0
            rect = rect.adjusted(-pad, -pad, pad, pad)

            # Soft outer glow (a few widening, fading strokes).
            for k in range(4, 0, -1):
                glow = QColor(ACCENT)
                glow.setAlpha(int((18 + 30 * pulse) / k))
                p.setPen(QPen(glow, 4 + k * 4))
                p.setBrush(Qt.BrushStyle.NoBrush)
                p.drawRoundedRect(rect, 8, 8)

            fill = QColor(ACCENT)
            fill.setAlpha(28)
            p.setBrush(QBrush(fill))
            p.setPen(QPen(ACCENT, 3))
            p.drawRoundedRect(rect, 8, 8)

            label = b.get("label") or ""
            if len(boxes) > 1:
                label = f"{i + 1}. {label}" if label else f"{i + 1}"
            if not label:
                continue
            tw = fm.horizontalAdvance(label) + 18
            th = fm.height() + 10
            bx = max(4.0, min(rect.x(), self.width() - tw - 4))
            # Candidate slots: stacked rows above the box, then rows below it.
            above = [rect.y() - (th + 6) - k * (th + 4) for k in range(4)]
            below = [rect.bottom() + 6 + k * (th + 4) for k in range(4)]
            candidates = [y for y in above if y >= 4] + [y for y in below if y + th <= self.height() - 4]
            badge = QRectF(bx, candidates[0] if candidates else rect.y(), tw, th)
            for y in candidates:
                trial = QRectF(bx, y, tw, th)
                if not any(trial.adjusted(-2, -2, 2, 2).intersects(r) for r in placed):
                    badge = trial
                    break
            placed.append(badge)
            path = QPainterPath()
            path.addRoundedRect(badge, 6, 6)
            p.fillPath(path, QColor(15, 23, 42, 235))
            p.setPen(QPen(ACCENT, 2))
            p.drawPath(path)
            p.setPen(QColor("#FFFFFF"))
            p.drawText(badge, Qt.AlignmentFlag.AlignCenter, label)
        p.end()


class Controller(QObject):
    def __init__(self, app, sock):
        super().__init__()
        self.app = app
        self.sock = sock
        self.state = {"boxes": [], "pulse": 0.0}
        self.windows = []
        self.phase = 0
        self.bus = Bus()
        self.bus.message.connect(self.handle)

        self.pulse_timer = QTimer(self)
        self.pulse_timer.timeout.connect(self.tick)
        self.ttl_timer = QTimer(self)
        self.ttl_timer.setSingleShot(True)
        self.ttl_timer.timeout.connect(self.clear)

        self.build_windows()
        app.screenAdded.connect(lambda _s: self.build_windows())
        app.screenRemoved.connect(lambda _s: self.build_windows())

    # ---- windows
    def build_windows(self):
        for w in self.windows:
            w.close()
            w.deleteLater()
        self.windows = [ScreenOverlay(s, self.state) for s in self.app.screens()]

    def desktop_rect(self):
        rect = None
        for s in self.app.screens():
            g = s.geometry()
            rect = g if rect is None else rect.united(g)
        return rect

    def screens_info(self):
        return [
            {
                "name": s.name(),
                "x": s.geometry().x(),
                "y": s.geometry().y(),
                "w": s.geometry().width(),
                "h": s.geometry().height(),
                "dpr": s.devicePixelRatio(),
            }
            for s in self.app.screens()
        ]

    def repaint_all(self):
        for w in self.windows:
            w.update()

    # ---- animation
    def tick(self):
        self.phase = (self.phase + 1) % 40
        t = self.phase / 40.0
        self.state["pulse"] = 1 - abs(2 * t - 1)  # triangle wave 0..1..0
        self.repaint_all()

    # ---- commands
    def clear(self):
        self.state["boxes"] = []
        self.pulse_timer.stop()
        self.ttl_timer.stop()
        self.repaint_all()

    def to_logical(self, b, space):
        x, y = float(b.get("x", 0)), float(b.get("y", 0))
        w, h = float(b.get("w", 80)), float(b.get("h", 40))
        if space == "normalized":
            d = self.desktop_rect()
            return {
                "x": d.x() + x * d.width(),
                "y": d.y() + y * d.height(),
                "w": max(4.0, w * d.width()),
                "h": max(4.0, h * d.height()),
                "label": str(b.get("label", ""))[:80],
            }
        return {"x": x, "y": y, "w": max(4.0, w), "h": max(4.0, h), "label": str(b.get("label", ""))[:80]}

    def handle(self, msg):
        addr = msg.pop("__addr", None)
        cmd = msg.get("cmd")
        if cmd is None:  # legacy single-box payload
            cmd = "clear" if msg.get("clear") or msg.get("visible") is False else "highlight"
            if cmd == "highlight":
                msg = {"space": "logical", "boxes": [msg]}

        if cmd == "ping":
            self.reply(addr, {"ok": True, "pid": os.getpid(), "screens": self.screens_info()})
        elif cmd == "clear":
            self.clear()
            self.reply(addr, {"ok": True})
        elif cmd == "highlight":
            space = msg.get("space", "logical")
            boxes = [self.to_logical(b, space) for b in (msg.get("boxes") or [])[:6]]
            self.state["boxes"] = boxes
            if boxes:
                self.pulse_timer.start(50)
                for w in self.windows:
                    w.raise_()
            else:
                self.pulse_timer.stop()
            ttl = float(msg.get("ttl") or 0)
            if ttl > 0:
                self.ttl_timer.start(int(ttl * 1000))
            else:
                self.ttl_timer.stop()
            self.repaint_all()
            self.reply(addr, {"ok": True, "drawn": boxes})
        elif cmd == "quit":
            self.reply(addr, {"ok": True})
            self.app.quit()

    def reply(self, addr, payload):
        if addr is None:
            return
        try:
            self.sock.sendto(json.dumps(payload).encode("utf-8"), addr)
        except OSError:
            pass


def listen(sock, bus):
    while True:
        try:
            data, addr = sock.recvfrom(65536)
        except OSError:
            return
        try:
            msg = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            continue
        if isinstance(msg, dict):
            msg["__addr"] = addr
            bus.message.emit(msg)


def main():
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.bind((HOST, PORT))
    except OSError:
        print(f"kdenlive-coach overlay: port {PORT} already in use (overlay already running?)", file=sys.stderr)
        return 0

    app = QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)
    signal.signal(signal.SIGINT, signal.SIG_DFL)
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    controller = Controller(app, sock)
    threading.Thread(target=listen, args=(sock, controller.bus), daemon=True).start()
    return app.exec()


if __name__ == "__main__":
    sys.exit(main())
