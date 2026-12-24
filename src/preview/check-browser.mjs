import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const [chrome, base, nativeCsv] = process.argv.slice(2);
assert(chrome && base && nativeCsv, "Usage: node check-browser.mjs CHROMIUM http://127.0.0.1:8000/preview/ NATIVE_WAVEFORM_CSV");
const scenarioUrl = new URL("demo.json", base).href;
const scenarioResponse = await fetch(scenarioUrl);
assert(scenarioResponse.ok, `Scenario request returned ${scenarioResponse.status}`);
const fixture = await scenarioResponse.json();
assert.equal(fixture.analog.native_comparison.samples, 401);
assert.equal(fixture.analog.samples.length, 401);
const native = new Map((await readFile(nativeCsv, "utf8")).trim().split(/\r?\n/).slice(1)
  .map(line => line.split(",").map(Number)));
const maxError = Math.max(...fixture.analog.samples.map(([ms, volts], index) => {
  const timestamp = Math.round(ms * 1e6);
  assert.equal(timestamp, 100_000 * index);
  assert(native.has(timestamp), `Missing native sample at ${timestamp} ns`);
  return Math.abs(native.get(timestamp) - volts);
}));
assert(maxError <= 1e-6, `Native waveform error: ${maxError} V`);

const profile = await mkdtemp(join(tmpdir(), "centameta-preview-"));
const browser = spawn(chrome, [`--user-data-dir=${profile}`, "--headless", "--remote-debugging-port=0",
  "--disable-background-networking", "about:blank"], {stdio: ["ignore", "ignore", "pipe"]});
let socket;
try {
  const port = await new Promise((resolve, reject) => {
    let diagnostic = "";
    browser.once("error", reject);
    browser.once("exit", code => reject(new Error(`Chromium exited ${code}: ${diagnostic}`)));
    browser.stderr.on("data", chunk => {
      diagnostic += chunk;
      const port = diagnostic.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
      if (port) resolve(port);
    });
  });
  const [page] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const pending = new Map(), requests = [], errors = [];
  let id = 0, replacement;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, message => message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result));
    socket.send(JSON.stringify({id, method, params}));
  });
  socket.onmessage = ({data}) => {
    const message = JSON.parse(data);
    if (message.id) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
    if (message.method === "Network.requestWillBeSent") requests.push(message.params.request.url);
    if (message.method === "Runtime.exceptionThrown") errors.push(message.params.exceptionDetails);
    if (message.method === "Fetch.requestPaused") {
      const {requestId} = message.params;
      send("Fetch.fulfillRequest", {
        requestId, responseCode: 200,
        responseHeaders: [{name:"Content-Type", value:"application/json"}],
        body: Buffer.from(JSON.stringify(replacement)).toString("base64"),
      }).catch(error => errors.push(error.message));
    }
  };
  const evaluate = async expression => {
    const result = await send("Runtime.evaluate", {expression, returnByValue: true});
    assert(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const until = async (condition, retries = 60) => {
    for (let i = 0; i < retries; i++) {
      if (await evaluate(condition)) return;
      await wait(100);
    }
    assert.fail(`Not observed: ${condition}; status: ${await evaluate("document.querySelector('output')?.textContent")}`);
  };
  const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const button = label => evaluate(`[...document.querySelectorAll('button')].find(x => x.textContent === ${JSON.stringify(label)}).click()`);
  const type = (plane, command) => evaluate(`(() => {
    const input = document.querySelector('#command-${plane}');
    input.value = ${JSON.stringify(command)};
    input.dispatchEvent(new Event('input',{bubbles:true}));
    input.form.requestSubmit();
  })()`);
  const complete = `document.querySelector('output')?.textContent.startsWith('COMPLETE')`;
  const rendered = `[...document.querySelectorAll('.pane-body')].map(e=>e.innerHTML)`;
  const loaded = `document.querySelectorAll('.pane').length===6 && !document.querySelector('#preview-loading')`;
  await send("Page.enable");
  await send("Network.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", {width:1280, height:800, deviceScaleFactor:1, mobile:false});
  await send("Page.navigate", {url:base});
  await until(loaded);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.pane h2')].map(e=>e.textContent)`),
    ["Node terminal","Circuit","Simulation","Edge terminal","Edge device","Dashboard"]);
  const columns = `getComputedStyle(document.querySelector('.grid')).gridTemplateColumns.split(' ').length`;
  assert.equal(await evaluate(columns), 3);

  const offline = {latency:0, downloadThroughput:0, uploadThroughput:0};
  await send("Network.emulateNetworkConditions", {...offline, offline:true});
  const count = requests.length;
  await type("EDGE", "step");
  await until(`document.querySelector('output').textContent.includes('01 OF')`);
  assert(await evaluate(`document.body.innerText.includes('Awaiting board manifest')`));
  assert(await evaluate(`document.body.innerText.includes('serial = labwired:')`));
  await type("EDGE", "reset");
  await type("NODE", "step");
  await until(`document.body.innerText.includes('ESP32-C3 DevKit')`);
  assert(!await evaluate(`document.querySelector('.diagram') !== null`));
  assert(await evaluate(`document.body.innerText.includes('edge: ready to configure')`));
  await type("NODE", "step");
  await until(`document.querySelector('.diagram') !== null`);
  await button("Play");
  await until(`document.querySelector('output').textContent.startsWith('PLAYING')`);
  await button("Pause");
  const paused = await evaluate(`document.querySelector('output').textContent`);
  await wait(550);
  assert.equal(await evaluate(`document.querySelector('output').textContent`), paused);
  for (let i = 0; i < fixture.node_log.length; i++) await button("Step");
  await until(complete);
  const first = await evaluate(rendered);
  assert.match(first[0], /PASS/);
  assert.match(first[1], /GPIO 8/);
  assert.match(first[2], /Hello world!/);
  assert.match(first[3], /simulated-broker:1883/);
  assert.match(first[5], /22\.23/);
  assert.equal(await evaluate(`document.querySelector('.waveform polyline').getAttribute('points').split(' ').length`), 401);
  await type("NODE", "reset");
  await type("EDGE", "reset");
  await type("NODE", "play");
  await type("EDGE", "play");
  await until(complete, 260);
  assert.deepEqual(await evaluate(rendered), first);

  await send("Emulation.setFocusEmulationEnabled", {enabled:true});
  await evaluate(`document.querySelector('[aria-label="Move Circuit earlier"]').focus()`);
  await send("Input.dispatchKeyEvent", {type:"keyDown", key:" ", code:"Space", text:" ", windowsVirtualKeyCode:32});
  await send("Input.dispatchKeyEvent", {type:"keyUp", key:" ", code:"Space", windowsVirtualKeyCode:32});
  await until(`document.querySelector('.pane h2').textContent==='Circuit'`);
  await click('[aria-label="Close Circuit"]');
  await until(`document.querySelectorAll('.pane').length===5`);
  await click(".windows summary");
  await click(".windows label:nth-child(2) input");
  await until(loaded);
  await send("Emulation.setDeviceMetricsOverride", {width:390, height:844, deviceScaleFactor:1, mobile:false});
  assert.equal(await evaluate(columns), 1);
  assert.equal(await evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"), 0);
  assert.equal(requests.length, count, "Replay made a network request");

  replacement = structuredClone(fixture);
  replacement.node_log.length = 2;
  replacement.node_log[1].components = ["Controller", "Relay"];
  replacement.node_log[1].connections = [{from:"Controller", to:"Relay", signal:"PA3"}];
  replacement.uart[0].text = "Replacement UART\n";
  replacement.edge_config.topic = "replacement/telemetry";
  replacement.telemetry[0].temperature_centi_c = -510;
  await send("Network.emulateNetworkConditions", {...offline, offline:false});
  await send("Network.setCacheDisabled", {cacheDisabled:true});
  await send("Fetch.enable", {patterns:[{urlPattern:scenarioUrl}]});
  await send("Page.navigate", {url:`${base}?replacement`});
  await until(`location.search === '?replacement' && ${loaded}`);
  for (let i = 0; i < 3; i++) await button("Step");
  await until(`document.body.innerText.includes('Replacement UART')`);
  const second = await evaluate(rendered);
  assert.match(second[0], /FAIL/);
  assert.match(second[1], /Controller → Relay: PA3/);
  assert.match(second[2], /Replacement UART/);
  assert.match(second[3], /replacement\/telemetry/);
  assert.match(second[5], /-5\.10/);
  assert.deepEqual(errors, []);
  console.log(`Chromium passed: isolated planes; late circuit patch; replacement scenario; typed/control parity; offline replay; window controls; 401 native samples, max error ${maxError} V.`);
} finally {
  socket?.close();
  if (browser.pid && browser.exitCode === null && browser.signalCode === null) {
    const exited = new Promise(resolve => browser.once("exit", resolve));
    browser.kill("SIGTERM");
    await exited;
  }
  await rm(profile, {recursive:true});
}
