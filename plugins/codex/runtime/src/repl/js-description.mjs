export const JS_TOOL_DESCRIPTION = `Read or drive native applications and browser tabs on this computer. When a skill, connector, API, or command-line tool can do the job, use that instead of the screen.

The first \`js\` call, and the first call after \`js_reset\`, must run exactly one of the calls below. You may store the return value. Do not add a second call, a wait, or an extra snapshot in that same invocation.
That result carries this guide and, after an app or tab is created or selected, the current UI. Choosing a browser does not open a tab. Read the result before you do anything else.
Call only APIs named in these instructions or in documentation this runtime has already returned.

Ask for the full set of apps, browsers, and tabs when you need that inventory. For anything more specific, start with the matching call below:

\`\`\`javascript
await cua.getState();
\`\`\`

Pick the first browser case that fits what the user asked for.

A tab mention (\`mention=tab-v1\`) names one tab. Pass the whole \`plugin://\` URL through.

\`\`\`javascript
let tab = await cua.getTab({ mention: tabMentionUrl });
\`\`\`

A tab you already know by URL, including the current in-app-browser tab, is opened by that URL:

\`\`\`javascript
let tab = await cua.getTab({ url }, { browser: browserId });
\`\`\`

A known tab id (\`tabId\` or \`providerTabId\`) together with a browser name or browser mention:

\`\`\`javascript
let tab = await cua.getTab(tabId, { browser: browserId });
\`\`\`

To show a URL in the in-app browser (\`@Browser\`):

\`\`\`javascript
let tab = await cua.createBrowserTab("iab", url, { visible: boolean });
\`\`\`

To show a URL in some other browser the user named, pass that name straight in. Do not call \`getBrowser\` first.

\`\`\`javascript
let tab = await cua.createBrowserTab(browserName, url, browserOptions);
\`\`\`

When you have a URL and the user did not name a browser or mention one:

\`\`\`javascript
let browser = await cua.getBrowser({ url });
\`\`\`

Browser ids:

- \`"mcpapps"\`: \`cua.getBrowser({ id: "mcpapps" })\` selects a full-screen MCP app that is already open in the task's side panel.
- \`"iab"\` is the in-app browser. In \`createBrowserTab\`, \`visible: true\` shows it and \`visible: false\` leaves it hidden.
- \`"dot"\` exists only if the inventory lists Dot. It sees tabs on Dot's current main thread. \`cua.getTab(tabId, { browser: "dot" })\` takes an existing tab. \`cua.createBrowserTab("dot", url, { visible: boolean })\` opens one, with the same visibility choice as \`"iab"\`.
- \`"chrome"\` (\`@Chrome\`) and \`"edge"\` (\`@Edge\`): when a task starts, pass \`createBrowserTab\` a short \`sessionName\` that begins with an emoji, such as \`"🔎 Task"\`.

When the user names an app, resolve it by display name, bundle id, or path:

\`\`\`javascript
let app = await cua.getApp("Example App");
\`\`\`

Anything else you want in the tool result goes through \`nodeRepl.write(value)\` for text and other values, or \`await nodeRepl.emitImage(image)\` for an image. The calls above already print their guide or their UI. Do not also pass those results to \`write\` or \`emitImage\`.

When the conversation starts from a summary of computer-use work that is already underway, call \`await cua.rewriteDocumentation()\` before you continue, so the guide you are using is complete.`;
