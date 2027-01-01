// Compile one case per process. Only disposable GitHub-hosted Macs.
// No capture, other app targets, input, clipboard, trust requests or persistent settings.
#import <Cocoa/Cocoa.h>
#import <dlfcn.h>
#import <stdatomic.h>
#import <time.h>
#import <unistd.h>

static const char *label;
static const char *flag(bool b) { return b ? "true" : "false"; }
static uint64_t now(void) { return clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW); }
static void pump(void) { [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.002]]; }
static NSDictionary *record(CGWindowID wid) {
    NSArray *rows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, wid));
    for (NSDictionary *row in rows)
        if ([row[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] == wid) return row;
    return nil;
}
static bool frame(CGWindowID wid, CGRect *rect) {
    NSDictionary *data = record(wid)[(__bridge NSString *)kCGWindowBounds];
    return data && CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)data, rect);
}
static int compare(const void *a, const void *b) {
    uint64_t x = *(const uint64_t *)a, y = *(const uint64_t *)b;
    return (x > y) - (x < y);
}
static void paired(bool (^before)(void), bool (^after)(void)) {
    enum { n = 101 };
    uint64_t times[2][n];
    bool good[] = {true, true};
    for (int i = -4; i < n; i++) for (int j = 0; j < 2; j++) @autoreleasepool {
        int side = (i & 1) ^ j;
        uint64_t start = now();
        bool ok = side ? after() : before();
        uint64_t elapsed = now() - start;
        if (i >= 0) { times[side][i] = elapsed; good[side] &= ok; }
    }
    for (int side = 0; side < 2; side++) {
        qsort(times[side], n, sizeof(uint64_t), compare);
        printf("MEASURE %s %s ok=%s median_us=%.2f p95_us=%.2f\n", label,
               side ? "candidate" : "public", flag(good[side]),
               times[side][50]/1000., times[side][95]/1000.);
    }
}
static NSWindow *fixture(int x) {
    NSWindow *w = [[NSWindow alloc] initWithContentRect:NSMakeRect(x, 100, 260, 180)
        styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
    [w orderFront:nil];
    return w;
}
#if CASE_movement
static atomic_uint_fast64_t arrived;
static CGWindowID watched;
static void moved(uint32_t type, void *bytes, size_t length, void *context, int connection) {
    uint32_t wid;
    if (type != 806 || !bytes || length < sizeof(wid)) return;
    memcpy(&wid, bytes, sizeof(wid));
    if (wid == watched) atomic_store(&arrived, now());
}
#endif
#if CASE_virtual
@interface NSObject (ResearchDisplay)
- (id)initWithDescriptor:(id)d;
- (id)initWithWidth:(unsigned)w height:(unsigned)h refreshRate:(double)r;
- (BOOL)applySettings:(id)s;
@end
static void extraDisplay(void) {
    uint64_t start = now();
    CGDirectDisplayID original = CGMainDisplayID();
    bool main = CGDisplayIsActive(original);
    printf("MEASURE virtual existing_active=%s lookup_us=%.2f\n", flag(main), (now()-start)/1000.);
    start = now();
    @autoreleasepool {
        id d = [NSClassFromString(@"CGVirtualDisplayDescriptor") new];
        [d setValuesForKeysWithDictionary:@{
            @"name":@"Temporary fixture", @"serialNum":@72, @"serialNumber":@72,
            @"vendorID":@37, @"productID":@17, @"maxPixelsWide":@1280, @"maxPixelsHigh":@720,
            @"sizeInMillimeters":[NSValue valueWithSize:NSMakeSize(320,180)],
            @"queue":dispatch_get_main_queue(),
            @"redPrimary":[NSValue valueWithPoint:NSMakePoint(.64,.33)],
            @"greenPrimary":[NSValue valueWithPoint:NSMakePoint(.30,.60)],
            @"bluePrimary":[NSValue valueWithPoint:NSMakePoint(.15,.06)],
            @"whitePoint":[NSValue valueWithPoint:NSMakePoint(.3127,.3290)]
        }];
        id display = [[NSClassFromString(@"CGVirtualDisplay") alloc] initWithDescriptor:d];
        id mode = [[NSClassFromString(@"CGVirtualDisplayMode") alloc] initWithWidth:1280 height:720 refreshRate:60];
        id s = [NSClassFromString(@"CGVirtualDisplaySettings") new];
        if (mode) [s setValue:@[mode] forKey:@"modes"];
        BOOL applied = mode && s && [display applySettings:s];
        CGDirectDisplayID did = [[display valueForKey:@"displayID"] unsignedIntValue];
        bool active = false;
        while (applied && did && did != original && now()-start < 3000000000ULL) {
            active = CGDisplayIsActive(did) && CGDisplayPixelsWide(did)==1280 && CGDisplayPixelsHigh(did)==720;
            if (active) break;
            pump();
        }
        printf("MEASURE virtual created=%s applied=%s active_mode=%s elapsed_us=%.2f\n",
               flag(display != nil), flag(applied), flag(active), (now()-start)/1000.);
    }
}
#endif

#define LOOKUP(fn, ret, ...) ret (*fn)(__VA_ARGS__) = dlsym(lib,#fn); \
    if (!fn) { printf("MEASURE %s resolved=false\n",label); return 0; }
static int run(void) {
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    [NSApp finishLaunching];
#if CASE_virtual
    extraDisplay();
#else
    void *lib = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LOCAL|RTLD_LAZY);
    if (!lib) return 2;
    LOOKUP(SLSMainConnectionID,int,void)
    int cid = SLSMainConnectionID();
    NSWindow * __attribute__((objc_precise_lifetime)) w = fixture(100);
    CGWindowID wid = (CGWindowID)w.windowNumber;
    pump();
    CGRect ref;
    if (!cid || !wid || !frame(wid,&ref)) { printf("MEASURE %s fixture=false\n",label); return 2; }
    bool (^onScreen)(void) = ^bool{
        return [record(wid)[(__bridge NSString *)kCGWindowIsOnscreen] boolValue];
    };
#if CASE_bounds
    LOOKUP(SLSGetWindowBounds,int,int,uint32_t,CGRect *)
    paired(^bool{ CGRect r; return frame(wid,&r) && CGRectEqualToRect(r,ref); },
           ^bool{ CGRect r; return !SLSGetWindowBounds(cid,wid,&r) && CGRectEqualToRect(r,ref); });
#elif CASE_level
    LOOKUP(SLSGetWindowLevel,int,int,uint32_t,int *)
    w.level = NSFloatingWindowLevel;
    pump();
    int level = (int)w.level;
    paired(^bool{ return [record(wid)[(__bridge NSString *)kCGWindowLayer] intValue] == level; },
           ^bool{ int v; return !SLSGetWindowLevel(cid,wid,&v) && v == level; });
#elif CASE_alpha
    LOOKUP(SLSGetWindowAlpha,int,int,uint32_t,float *)
    w.alphaValue = .625;
    pump();
    paired(^bool{ return fabs([record(wid)[(__bridge NSString *)kCGWindowAlpha] doubleValue]-.625)<.01; },
           ^bool{ float v; return !SLSGetWindowAlpha(cid,wid,&v) && fabs(v-.625)<.01; });
#elif CASE_ordered
    LOOKUP(SLSWindowIsOrderedIn,int,int,uint32_t,uint8_t *)
    paired(onScreen,^bool{ uint8_t v=0; return !SLSWindowIsOrderedIn(cid,wid,&v) && v; });
    [w orderOut:nil]; pump();
    uint8_t v=1;
    printf("MEASURE ordered out=%s\n",flag(!SLSWindowIsOrderedIn(cid,wid,&v) && !v));
#elif CASE_display || CASE_current || CASE_spaces
    LOOKUP(SLSCopyManagedDisplayForWindow,CFStringRef,int,uint32_t)
    NSString *display = CFBridgingRelease(SLSCopyManagedDisplayForWindow(cid,wid));
    CGDirectDisplayID did = [w.screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
#if CASE_display
    LOOKUP(SLSCopyBestManagedDisplayForRect,CFStringRef,int,CGRect)
    NSString *wanted = CFBridgingRelease(SLSCopyBestManagedDisplayForRect(cid,ref));
    paired(^bool{
        CGDirectDisplayID ids[16]; uint32_t count=0; CGRect r;
        if (!frame(wid,&r) || CGGetDisplaysWithRect(r,16,ids,&count)) return false;
        return count == 1 && ids[0] == did;
    },^bool{
        NSString *s = CFBridgingRelease(SLSCopyManagedDisplayForWindow(cid,wid));
        return s && wanted && [s caseInsensitiveCompare:wanted] == NSOrderedSame;
    });
#else
    LOOKUP(SLSManagedDisplayGetCurrentSpace,uint64_t,int,CFStringRef)
    LOOKUP(SLSCopySpacesForWindows,CFArrayRef,int,int,CFArrayRef)
    if (!display) { printf("MEASURE %s display=false\n",label); return 0; }
    NSArray *windows = @[@(wid)];
    NSArray *(^spaces)(void) = ^NSArray *{
        return CFBridgingRelease(SLSCopySpacesForWindows(cid,7,(__bridge CFArrayRef)windows));
    };
    uint64_t (^current)(void) = ^uint64_t{
        return SLSManagedDisplayGetCurrentSpace(cid,(__bridge CFStringRef)display);
    };
#if CASE_current
    NSArray *membership = spaces();
    paired(onScreen,^bool{ uint64_t v=current(); return v && [membership containsObject:@(v)]; });
#else
    uint64_t sid=current();
    paired(onScreen,^bool{ return sid && [spaces() containsObject:@(sid)]; });
#endif
#endif
#elif CASE_children
    LOOKUP(SLSCopyAssociatedWindows,CFArrayRef,int,uint32_t)
    NSWindow *child = fixture(170);
    [w addChildWindow:child ordered:NSWindowAbove];
    pump();
    NSNumber *expected = @(child.windowNumber);
    paired(^bool{
        NSArray *rows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly,0));
        for (NSDictionary *row in rows)
            if ([row[(__bridge NSString *)kCGWindowNumber] isEqual:expected] &&
                [row[(__bridge NSString *)kCGWindowOwnerPID] intValue] == getpid()) return true;
        return false;
    },^bool{
        NSArray *a = CFBridgingRelease(SLSCopyAssociatedWindows(cid,wid));
        return [a containsObject:expected];
    });
    [w removeChildWindow:child];
#elif CASE_movement
    LOOKUP(SLSRegisterConnectionNotifyProc,int,int,typeof(&moved),uint32_t,void *)
    LOOKUP(SLSRequestNotificationsForWindows,int,int,uint32_t *,int)
    watched = wid;
    bool ok = !SLSRegisterConnectionNotifyProc(cid,moved,806,NULL) && !SLSRequestNotificationsForWindows(cid,&wid,1);
    pump();
    for (int i = 0; i < 5; i++) {
        atomic_store(&arrived,0);
        uint64_t start=now();
        [w setFrameOrigin:NSMakePoint(130+20*i,100)];
        while (now()-start < 50000000) pump();
        CGRect r;
        bool changed = frame(wid,&r) && r.origin.x==130+20*i;
        uint64_t polled=now();
        uint64_t t=atomic_load(&arrived);
        printf("MEASURE movement subscribed=%s event=%s event_us=%.2f changed=%s poll_us=%.2f\n",
               flag(ok),flag(t>=start),t>=start?(t-start)/1000.:-1.,flag(changed),(polled-start)/1000.);
    }
#else
#error Missing case
#endif
#endif
    return 0;
}
int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 2 || ![NSProcessInfo.processInfo.environment[@"HOSTED"] isEqual:@"github-hosted"] ||
            ![NSProcessInfo.processInfo.environment[@"GITHUB_ACTIONS"] isEqual:@"true"]) return 2;
        label = argv[1];
        @try { return run(); }
        @catch (NSException *error) { printf("MEASURE %s exception=true\n",label); return 2; }
    }
}
