"""A window drawn by Qt Quick, with one target of each kind that takes a click, for scripts/drawn-apps/run.mjs.
Writes to argv[1], a line of JSON each: where its targets are, every mouse event the program is given, and every target that took one.
  area     a MouseArea            tap     a TapHandler           drawn   an item that draws and takes the mouse itself
  child    a native child window  view    a plain view of macOS  over    a borderless window of the same program over the first one
  poll     as drawn, but it goes by where the mouse is, not by the event"""
import json
import sys
import time

import objc
from AppKit import NSApp, NSBezierPath, NSColor, NSEvent, NSScreen, NSView
from PySide6.QtCore import QAbstractNativeEventFilter, QObject, QRect, Qt, QTimer, QUrl, Slot
from PySide6.QtGui import QBackingStore, QColor, QCursor, QGuiApplication, QPainter, QRegion, QWindow
from PySide6.QtQml import QQmlApplicationEngine, qmlRegisterType
from PySide6.QtQuick import QQuickPaintedItem

out = open(sys.argv[1], "a", buffering=1)
W, ROW, H = 420, 90, 630


def say(**what):
    out.write(json.dumps({"t": round(time.time(), 3), **what}) + "\n")


class Drawn(QQuickPaintedItem):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.setAcceptedMouseButtons(Qt.AllButtons)
        self.count = 0

    def paint(self, painter):
        painter.fillRect(self.boundingRect().toRect(), QColor("steelblue" if self.count % 2 else "darkblue"))

    def mousePressEvent(self, event):
        polls = self.objectName() == "poll"
        inside = self.contains(self.mapFromGlobal(QCursor.pos())) if polls else True
        say(took=self.objectName() + ("" if inside else "-elsewhere"), what="press", x=event.position().x(), y=event.position().y())
        event.accept()

    def mouseReleaseEvent(self, event):
        self.count += 1
        self.update()
        say(took=self.objectName(), what="click")


class Raw(QWindow):
    """A window of its own that paints itself: a child of the drawn one, or a borderless one over it."""
    def __init__(self, name, parent=None):
        super().__init__(parent)
        self.name = name
        self.store = QBackingStore(self)

    def draw(self):
        if not self.isExposed():
            return
        area = QRect(0, 0, self.width(), self.height())
        self.store.resize(self.size())
        self.store.beginPaint(QRegion(area))
        painter = QPainter(self.store.paintDevice())
        painter.fillRect(area, QColor("darkgreen"))
        painter.end()
        self.store.endPaint()
        self.store.flush(QRegion(area))

    def exposeEvent(self, _):
        self.draw()

    def mousePressEvent(self, _):
        say(took=self.name, what="press")

    def mouseReleaseEvent(self, _):
        say(took=self.name, what="click")


class Plain(NSView):
    def drawRect_(self, _):
        NSColor.brownColor().set()
        NSBezierPath.fillRect_(self.bounds())

    def mouseDown_(self, _):
        say(took="view", what="press")

    def mouseUp_(self, _):
        say(took="view", what="click")


class Sees(QAbstractNativeEventFilter):
    def nativeEventFilter(self, kind, message):
        try:
            event = objc.objc_object(c_void_p=int(message))
            if event.type() in (1, 2, 3, 4, 5, 6):
                at = event.locationInWindow()
                real = NSEvent.mouseLocation()
                say(event=int(event.type()), window=int(event.windowNumber()), x=round(at.x, 1), y=round(at.y, 1), clicks=int(event.clickCount()) if event.type() != 5 else 0,
                    active=bool(NSApp.isActive()), key=bool(NSApp.keyWindow() is not None), mouse=[round(real.x), round(real.y)])
        except Exception as error:
            say(error=str(error))
        return False, 0


class Tells(QObject):
    @Slot(str, str)
    def took(self, name, what):
        say(took=name, what=what)


QML = """
import QtQuick
import QtQuick.Window
import Own
Window {
    width: 420; height: 630; x: 80; y: 90; visible: true; title: "Drawn"; color: "black"
    Column {
        Rectangle { width: 420; height: 90; color: "darkred"; MouseArea { anchors.fill: parent; onPressed: tells.took("area", "press"); onClicked: tells.took("area", "click") } }
        Rectangle { width: 420; height: 90; color: "purple"; TapHandler { onPressedChanged: if (pressed) tells.took("tap", "press"); onTapped: tells.took("tap", "click") } }
        Drawn { objectName: "drawn"; width: 420; height: 90 }
        Drawn { objectName: "poll"; width: 420; height: 90 }
    }
}
"""

app = QGuiApplication(sys.argv[:1])
seen = Sees()
app.installNativeEventFilter(seen)
qmlRegisterType(Drawn, "Own", 1, 0, "Drawn")
tells = Tells()
engine = QQmlApplicationEngine()
engine.rootContext().setContextProperty("tells", tells)
engine.loadData(QML.encode(), QUrl())
top = engine.rootObjects()[0]
child = Raw("child", top)
child.setGeometry(0, ROW * 4, W, ROW)
child.show()
over = Raw("over")
over.setFlags(Qt.Tool | Qt.FramelessWindowHint | Qt.WindowDoesNotAcceptFocus)
over.setTransientParent(top)
over.setGeometry(top.x(), top.y() + ROW * 6, W, ROW)
over.show()


def lay_out():
    content = objc.objc_object(c_void_p=int(top.winId()))
    plain = Plain.alloc().initWithFrame_(((0, 0 if not content.isFlipped() else ROW * 5), (W, ROW)))
    if not content.isFlipped():
        plain.setFrameOrigin_((0, H - ROW * 6))
    content.addSubview_(plain)
    names = ["area", "tap", "drawn", "poll", "child", "view", "over"]
    say(ready=True, pid=app.applicationPid(), window=int(content.window().windowNumber()), over=int(objc.objc_object(c_void_p=int(over.winId())).window().windowNumber()),
        targets={name: [top.x() + W / 2, top.y() + ROW * i + ROW / 2] for i, name in enumerate(names)}, screen=NSScreen.mainScreen().frame().size.height)
    lay_out.keep = plain


QTimer.singleShot(1500, lay_out)
app.exec()
