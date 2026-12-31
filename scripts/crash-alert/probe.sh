#!/bin/bash
# after the crash
sleep 1
/usr/bin/log show --last 40s --style compact --predicate 'process == "ReportCrash" OR process == "UserNotificationCenter" OR process == "osanalyticshelper" OR process == "Problem Reporter"' | cut -c1-300 | grep -viE "xpc|tcc_access" | tail -70
/usr/bin/strings -n 5 /System/Library/CoreServices/ReportCrash | grep -iE "dialog|notif|interactive|session|developer|prompt|alert" | head -40
