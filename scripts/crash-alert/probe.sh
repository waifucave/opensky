#!/bin/bash
F=/System/Library/PrivateFrameworks/CrashReporterSupport.framework/Versions/A/Resources
ls $F | tr '\n' ' '; echo; echo EN; plutil -convert json -r -o - $F/en.lproj/Localizable.strings; echo DE; plutil -convert json -r -o - $F/de.lproj/Localizable.strings
echo JA; plutil -convert json -r -o - $F/ja.lproj/Localizable.strings | grep -iE "quit|reopen|report|ignore|respond"
launchctl print-disabled gui/$UID | grep -i crash; launchctl print gui/$UID/com.apple.ReportCrash | head -8
launchctl enable gui/$UID/com.apple.ReportCrash; launchctl bootstrap gui/$UID /System/Library/LaunchAgents/com.apple.ReportCrash.plist; echo "bootstrap $?"
sudo launchctl enable system/com.apple.ReportCrash.Root; sudo launchctl bootstrap system /System/Library/LaunchDaemons/com.apple.ReportCrash.Root.plist; echo "root $?"
ls /System/Library/LaunchAgents | grep -iE "crash|usernotificationcenter"
