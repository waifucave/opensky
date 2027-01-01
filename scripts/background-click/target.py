"""A Qt surface in a native child view. Only our runner launches it."""
import ctypes
import json
import os
from pathlib import Path
import sys

if os.environ.get("PROBE_HOST") != "github-hosted" or os.environ.get("GITHUB_ACTIONS") != "true":
    raise SystemExit("Actions only")

import objc
from AppKit import NSApp, NSEvent, NSScreen
from PySide6.QtCore import QPoint, QRect, QTimer, qVersion
from PySide6.QtGui import QBackingStore, QColor, QCursor, QGuiApplication, QPainter, QRegion, QWindow

root = Path(sys.argv[1])
probe = ctypes.CDLL(os.path.join(os.environ["RUNNER_TEMP"], "probe.dylib"))
probe.counts.restype = ctypes.c_char_p
events = (root / "qt").open("w", buffering=1)


class Surface(QWindow):
    def __init__(self, parent):
        super().__init__(parent)
        self.store = QBackingStore(self)
        self.moved = 0

    def exposeEvent(self, event):
        if self.isExposed():
            area = QRect(0, 0, self.width(), self.height())
            self.store.resize(self.size())
            self.store.beginPaint(QRegion(area))
            painter = QPainter(self.store.paintDevice())
            painter.fillRect(area, QColor("teal"))
            painter.end()
            self.store.endPaint()
            self.store.flush(QRegion(area))

    def mouseMoveEvent(self, event):
        self.moved += 1

    def record(self, kind, event):
        pos = event.position().toPoint()
        screen = event.globalPosition().toPoint()
        cursor = QCursor.pos()
        real = NSEvent.mouseLocation()
        # Independent acceptance rules on the very same incoming samples.
        row = dict(kind=kind, point=[pos.x(), pos.y()], screen=[screen.x(), screen.y()],
                   qt=[cursor.x(), cursor.y()], ns=[round(real.x), round(height - real.y)],
                   buttons=probe.buttons(), active=bool(NSApp.isActive()), key=bool(window.isKeyWindow()),
                   qtActive=top.isActive(), moved=self.moved, stamp=event.timestamp())
        print(json.dumps(row), file=events)
        event.accept()

    def mousePressEvent(self, event):
        self.record("down", event)

    def mouseDoubleClickEvent(self, event):
        self.record("double", event)

    def mouseReleaseEvent(self, event):
        self.record("up", event)


def sample():
    frame = window.frame()
    p = view.mapToGlobal(QPoint(0, 0))
    state = dict(version=qVersion(), window=int(window.windowNumber()),
                 left=round(frame.origin.x), top=round(height-frame.origin.y-frame.size.height),
                 x=p.x(), y=p.y(), active=bool(NSApp.isActive()), key=bool(window.isKeyWindow()),
                 space=bool(window.isOnActiveSpace()), mini=bool(window.isMiniaturized()),
                 exposed=view.isExposed(), sensors=json.loads(probe.counts()))
    (root / "next").write_text(json.dumps(state))
    (root / "next").replace(root / "state")


app = QGuiApplication(sys.argv[:1])
top = QWindow()
top.setTitle("Drawn target")
top.setGeometry(80, 120, 320, 220)
view = Surface(top)
view.setGeometry(20, 20, 280, 180)
top.show()
view.show()
window = objc.objc_object(c_void_p=int(view.winId())).window()
window.setAcceptsMouseMovedEvents_(True)
height = NSScreen.screens()[0].frame().size.height
probe.observe(bytes(root / "raw"))
if sys.argv[2] == "mini":
    QTimer.singleShot(500, lambda: window.miniaturize_(None))
timer = QTimer()
timer.timeout.connect(sample)
QTimer.singleShot(900, lambda: timer.start(50))
app.exec()
