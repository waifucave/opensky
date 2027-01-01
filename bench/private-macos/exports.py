"""Read exact Mach-O export names. No framework loading or calls."""
import subprocess

groups = {
    "SkyLight": """
        SLSMainConnectionID SLSGetWindowBounds SLSGetWindowLevel SLSGetWindowAlpha
        SLSWindowIsOrderedIn SLSCopyAssociatedWindows SLSCopyManagedDisplayForWindow SLSCopyBestManagedDisplayForRect
        SLSCopySpacesForWindows SLSManagedDisplayGetCurrentSpace SLSCopyManagedDisplaySpaces
        SLSRegisterConnectionNotifyProc SLSRequestNotificationsForWindows SLSRemoveConnectionNotifyProc
        SLSGetWindowOwner SLSConnectionGetPID SLSManagedDisplayIsAnimating SLSGetActiveSpace
        SLSWindowQueryWindows SLSWindowQueryResultCopyWindows SLSWindowIteratorAdvance
        SLSWindowIteratorGetWindowID SLSWindowIteratorGetParentID SLSWindowIteratorGetBounds
        SLSGetWindowFlushSeed SLSWindowDirtyRegionSeed SLSGetProcessMenuBarWindowList
        SLSCopyActiveMenuBarDisplayIdentifier SLSGetDockRectWithOrientation
        SLSMoveWindowsToManagedSpace SLSManagedDisplaySetCurrentSpace SLSMoveWindow
        SLSOrderWindow SLSSetWindowBackgroundBlurRadius SLSSetWindowBackgroundBlurRadiusStyle
        SLSWindowSetShadowProperties SLSSetWindowAlpha SLSGetWindowTags
        SLPSGetTypingFocusProcess SLPSGetKeyFocusProcess SLPSGetFrontProcess
        SLSGetGestureEventSubmask SLSAddDragRegionInWindow SLEventSetWindowLocation
        SLSWindowIsMinimized SLSWindowIsMinimizedInSpace SLSWindowGetMinimized
        SLSGetWindowIsMinimized SLSWindowIsMiniaturized _SLSWindowIsMinimized
        SLSManagedWindowIsMinimized CGSOrderWindow CGEventSetWindowLocation
        SLSCopyCurrentSessionDictionary SLSHWCaptureWindowList
    """,
    "CoreGraphics": """
        CGSOrderWindow CGSMainConnectionID CGEventSetWindowLocation CGWindowListCreateImage
        CGSWindowIsMinimized CGSIsWindowMinimized _CGSWindowIsMinimized
        CGSCopyManagedDisplaySpaces CGSCopySpacesForWindows CGSGetWindowBounds
        CGSessionCopyCurrentDictionary OBJC_CLASS_$_CGVirtualDisplay
        OBJC_CLASS_$_CGVirtualDisplayDescriptor OBJC_CLASS_$_CGVirtualDisplaySettings
        OBJC_CLASS_$_CGVirtualDisplayMode
    """,
    "HIServices": """
        _AXUIElementGetWindow _AXUIElementGetActualPid _AXUIElementGetIsProcessSuspended
        _AXUIElementCopyElementAtPositionIncludeIgnored _AXUIElementPerformBlockOnSecondaryAXThread
        GetProcessForPID SetFrontProcess PasteboardCreateWithCFPasteboard
    """,
    "CoreDisplay": "CoreDisplay_DisplayCreateInfoDictionary CoreDisplay_Display_GetUserBrightness",
    "DisplayServices": """
        DisplayServicesCanChangeBrightness DisplayServicesGetBrightness DisplayServicesSetBrightness
        DisplayServicesRegisterForBrightnessChangeNotifications
    """,
    "CoreBrightness": "OBJC_CLASS_$_BrightnessSystemClient OBJC_CLASS_$_CBBlueLightClient",
    "MultitouchSupport": """
        MTDeviceCreateList MTRegisterContactFrameCallback MTDeviceStart MTDeviceStop
        MTDeviceDispatchMomentumScrollEvent
    """,
    "MediaRemote": """
        MRMediaRemoteGetNowPlayingInfo MRMediaRemoteGetNowPlayingApplicationPID
        MRMediaRemoteRegisterForNowPlayingNotifications MRMediaRemoteSendCommand
    """,
    "ControlCenter": "OBJC_CLASS_$__TtC13ControlCenter19ControlCenterModule",
    "UserNotificationsCore": "OBJC_CLASS_$_UNCLocalNotificationClient",
    "IOKit": "IOPMIsADarkWake IOPMRequestSysWake",
    "CoreAudio": "AudioHardwareCreateProcessTap OBJC_CLASS_$_CATapDescription",
}
for framework, names in groups.items():
    folder = "PrivateFrameworks"
    if framework in ("CoreGraphics", "CoreDisplay", "CoreAudio", "IOKit"):
        folder = "Frameworks"
    if framework == "HIServices":
        folder = "Frameworks/ApplicationServices.framework/Versions/A/Frameworks"
    path = f"/System/Library/{folder}/{framework}.framework/Versions/A/{framework}"
    lines = subprocess.check_output(["/usr/bin/dyld_info", "-exports", path], text=True)
    symbols = {parts[1][1:] for parts in map(str.split, lines.splitlines())
               if len(parts) >= 2 and parts[1].startswith("_")}
    if not symbols:
        raise RuntimeError(f"No export table for {framework}")
    for name in names.split():
        print(f"EXPORT {framework} {name} {str(name in symbols).lower()}")
