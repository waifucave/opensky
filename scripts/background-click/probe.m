// Loaded by the two fixtures on a disposable Actions desktop only.
#import <Cocoa/Cocoa.h>
#import <Carbon/Carbon.h>
#import <GameController/GameController.h>
#import <dlfcn.h>
#import <unistd.h>

static void checkHost(void) {
    if (![[NSProcessInfo.processInfo.environment objectForKey:@"PROBE_HOST"] isEqual:@"github-hosted"]) abort();
}

// Receiver. Count real callbacks, including callbacks that precede NSView dispatch.
static int local, global, tapped, hardware, keys, moves, entries, disabled;
static CFMachPortRef tap;
static id localObserver, globalObserver;
static FILE *logFile;
static CGEventRef receive(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *ctx) {
    if (type == kCGEventLeftMouseDown) tapped++;
    else if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) disabled++;
    return event;
}

void observe(const char *path) {
    checkHost();
    logFile = fopen(path, "w");
    if (!logFile) abort();
    setlinebuf(logFile);
    localObserver = [NSEvent addLocalMonitorForEventsMatchingMask:
        NSEventMaskLeftMouseDown | NSEventMaskLeftMouseUp | NSEventMaskKeyDown |
        NSEventMaskMouseMoved | NSEventMaskMouseEntered handler:^NSEvent *(NSEvent *e) {
        if (e.type == NSEventTypeKeyDown) keys++;
        else if (e.type == NSEventTypeMouseMoved) moves++;
        else if (e.type == NSEventTypeMouseEntered) entries++;
        else {
            if (e.type == NSEventTypeLeftMouseDown) local++;
            NSPoint p = e.locationInWindow;
            fprintf(logFile, "%ld %ld %.2f %.2f %ld %ld %ld %.9f %d %d\n",
                (long)e.type, (long)e.windowNumber, p.x, p.y, (long)e.eventNumber,
                (long)e.subtype, (long)e.clickCount, e.timestamp, NSApp.active, e.window.keyWindow);
        }
        return e;
    }];
    globalObserver = [NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskLeftMouseDown
        handler:^(NSEvent *e) { global++; }];
    if (CGPreflightListenEventAccess() || AXIsProcessTrusted()) {
        tap = CGEventTapCreateForPid(getpid(), kCGHeadInsertEventTap, kCGEventTapOptionListenOnly,
            CGEventMaskBit(kCGEventLeftMouseDown), receive, NULL);
        if (tap) {
            CFRunLoopSourceRef s = CFMachPortCreateRunLoopSource(NULL, tap, 0);
            CFRunLoopAddSource(CFRunLoopGetMain(), s, kCFRunLoopCommonModes);
            CFRelease(s);
        }
    }
    for (GCMouse *mouse in GCMouse.mice) {
        mouse.mouseInput.leftButton.pressedChangedHandler =
            ^(GCControllerButtonInput *button, float value, BOOL pressed) {
                if (pressed) hardware++;
            };
    }
}

const char *counts(void) {
    static char buf[256];
    snprintf(buf, sizeof buf, "{\"local\":%d,\"global\":%d,\"tap\":%d,\"gc\":%d,\"keys\":%d,\"moves\":%d,\"entries\":%d}",
        localObserver ? local : -1, globalObserver ? global : -1,
        tap && !disabled && CGEventTapIsEnabled(tap) ? tapped : -1,
        GCMouse.mice.count && GCMouse.mice.firstObject.mouseInput.leftButton.pressedChangedHandler ? hardware : -1,
        keys, moves, entries);
    return buf;
}

int buttons(void) {
    return CGEventSourceButtonState(kCGEventSourceStateHIDSystemState, kCGMouseButtonLeft)
        | (CGEventSourceButtonState(kCGEventSourceStateCombinedSessionState, kCGMouseButtonLeft) << 1);
}

// Sender. Never change route after a post. The only possible target is the child fixture.
static void (*windowLocation)(CGEventRef, CGPoint);
static void (*skyPost)(pid_t, CGEventRef);
static int32_t (*recordPost)(const ProcessSerialNumber *, const void *);
static ProcessSerialNumber psn;
static pid_t child;
static uint32_t wid;
static CGEventSourceRef source;
int prepare(int pid, int window) {
    checkHost();
    if (!AXIsProcessTrusted() || !CGPreflightPostEventAccess()) return 0;
    void *sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW);
    if (!sky) return 0;
    windowLocation = dlsym(sky, "CGEventSetWindowLocation");
    skyPost = dlsym(sky, "SLEventPostToPid");
    recordPost = dlsym(sky, "SLPSPostEventRecordTo");
    if (!source) source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (!source || !windowLocation) return 0;
    child = pid;
    wid = window;
    return 1 | (skyPost ? 2 : 0) | (recordPost && GetProcessForPID(pid, &psn) == noErr ? 4 : 0);
}

// Activation notice only. No off-screen press, no message to the user's app.
// Record layout from Cua's input/skylight.rs, see docs/research/background-click.md.
int notice(int active) {
    unsigned char data[248] = {0};
    data[4] = sizeof data;
    data[8] = NSEventTypeAppKitDefined;
    data[138] = active ? 1 : 2;
    memcpy(data + 60, &wid, sizeof wid);
    return recordPost(&psn, data);
}

void sendMouse(int useSky, int move, int x, int y, int left, int top) {
    CGEventType kinds[] = {kCGEventMouseMoved, kCGEventLeftMouseDown, kCGEventLeftMouseUp};
    for (int i = move ? 0 : 1; i < (move ? 1 : 3); i++) {
        CGPoint point = CGPointMake(x,y);
        CGEventRef e = CGEventCreateMouseEvent(source, kinds[i], point, kCGMouseButtonLeft);
        if (!e) abort();
        CGEventSetLocation(e, point);
        if (i) CGEventSetIntegerValueField(e, kCGMouseEventClickState, 1);
        CGEventSetIntegerValueField(e, 51, wid);
        CGEventSetIntegerValueField(e, kCGMouseEventWindowUnderMousePointer, wid);
        CGEventSetIntegerValueField(e, kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent, wid);
        windowLocation(e, CGPointMake(x-left, y-top));
        if (useSky) skyPost(child, e);
        else CGEventPostToPid(child, e);
        CFRelease(e);
    }
}

// One plain letter routed by the session, only while our own text field has focus.
int typeLetter(void) {
    if (!source || NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != getpid()
        || !NSApp.active || ![NSApp.keyWindow.firstResponder isKindOfClass:NSTextView.class]
        || NSApp.modalWindow || NSApp.keyWindow.attachedSheet) return 0;
    for (int down = 1; down >= 0; down--) {
        CGEventRef e = CGEventCreateKeyboardEvent(source, kVK_ANSI_A, down);
        CGEventSetFlags(e, 0);
        CGEventPost(kCGSessionEventTap, e);
        CFRelease(e);
    }
    return 1;
}
