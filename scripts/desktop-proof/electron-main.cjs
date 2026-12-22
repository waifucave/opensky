const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.whenReady().then(() => new BrowserWindow({ width: 700, height: 500, title: "OpenSky page" }).loadFile(path.join(__dirname, "page.html")));
