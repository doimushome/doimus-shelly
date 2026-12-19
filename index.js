"use strict";

const os = require("os");

const TIMEOUT = 5000;

const SHELLY_TYPES = {
  "SHSW-1": { model: "Shelly 1", cat: "switch", relays: 1, pm: false },
  "SHSW-PM": { model: "Shelly 1PM", cat: "switch", relays: 1, pm: true },
  "SHSW-21": { model: "Shelly 2", cat: "switch", relays: 2, pm: false },
  "SHSW-25": { model: "Shelly 2.5", cat: "switch", relays: 2, pm: true },
  "SHPLG-1": { model: "Shelly Plug", cat: "outlet", relays: 1, pm: true },
  "SHPLG-2": { model: "Shelly Plug S", cat: "outlet", relays: 1, pm: true },
  "SHPLG-3": { model: "Shelly Plug US", cat: "outlet", relays: 1, pm: true },
  "SHBLB-1": { model: "Shelly Bulb", cat: "light" },
  "SHDUO-1": { model: "Shelly Duo", cat: "light" },
  "SHRGBWW-01": { model: "Shelly RGBWW", cat: "light" },
  "SHDIM-1": { model: "Shelly Dimmer", cat: "light" },
  "SHTW-1": { model: "Shelly HT", cat: "sensor-ht" },
  "SHMOT-1": { model: "Shelly Motion", cat: "sensor-motion" },
  "SHMOT-2": { model: "Shelly Motion 2", cat: "sensor-motion" },
  "SHDW-1": { model: "Shelly Door/Window", cat: "sensor-contact" },
  "SHDW-2": { model: "Shelly Door/Window 2", cat: "sensor-contact" },
  SHEM: { model: "Shelly EM", cat: "sensor-em", channels: 2 },
  "SHEM-3": { model: "Shelly 3EM", cat: "sensor-em", channels: 3 },
};

// Generation-2 devices are recognised by the prefix of their type; each
// prefix maps to the device it describes.
const GEN2_PREFIXES = {
  SNSW: (type, info) => ({
    cat: "switch",
    relays: info.num_relays || (/2PM|02P/i.test(type) ? 2 : 1),
    pm: /P/i.test(type),
  }),
  SPSW: (type, info) => ({
    cat: "switch",
    relays:
      info.num_relays ||
      (type.includes("3")
        ? 3
        : type.includes("4")
          ? 4
          : type.includes("2")
            ? 2
            : 1),
    pm: /P/i.test(type),
  }),
  SNPL: () => ({ cat: "outlet", relays: 1, pm: true }),
  SNSN: (type) => ({ cat: /I4/i.test(type) ? "sensor-input" : "sensor" }),
};

function classifyDevice(info) {
  const type = info.type || "";
  const known = SHELLY_TYPES[type];
  if (known) return known;

  for (const [prefix, build] of Object.entries(GEN2_PREFIXES)) {
    if (type.startsWith(prefix)) {
      return { model: type, ...build(type, info) };
    }
  }

  const fallbackRelays = info.num_relays || 0;
  if (fallbackRelays > 0) {
    return { model: type, cat: "switch", relays: fallbackRelays, pm: false };
  }
  return { model: type, cat: "sensor" };
}

async function httpGet(host, path, timeout = TIMEOUT) {
  let res;
  try {
    res = await fetch("http://" + host + path, {
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    if (e && (e.name === "AbortError" || e.name === "TimeoutError")) {
      throw new Error("Timeout");
    }
    throw e;
  }
  if (res.status !== 200) throw new Error("HTTP " + res.status);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error("Bad JSON");
  }
}

function buildDeviceId(mac, suffix) {
  const m = (mac || "").replace(/:/g, "").toLowerCase();
  return "shelly-" + m + (suffix ? "-" + suffix : "");
}

// Declarative UI descriptor for power-monitoring devices — renders the
// energy readouts as labelled rows instead of the generic key/value list.
function energyDescriptor(capabilities) {
  const has = (k) => capabilities.includes(k);
  const rows = [];
  if (has("on")) rows.push({ type: "toggle", key: "on", label: "On/Off" });
  if (has("power")) rows.push({ type: "value", key: "power", label: "Power", unit: "W" });
  if (has("voltage")) rows.push({ type: "value", key: "voltage", label: "Voltage", unit: "V" });
  if (has("current")) rows.push({ type: "value", key: "current", label: "Current", unit: "A" });
  if (has("energy")) rows.push({ type: "value", key: "energy", label: "Energy", unit: "kWh" });
  return { ui: { sections: [{ title: "Energy", rows }] } };
}

let log = null;
let pollTimer = null;
let pollInFlight = false;
let savedApi = null;
const meta = new Map();
const discoveredIps = new Set();
const lastStates = new Map();

async function pollOneDevice(deviceId, m, api) {
  try {
    const status = await httpGet(m.ip, "/status");
    updateDeviceState(deviceId, m, status, api);
  } catch (e) {
    log("debug", "Poll error for " + deviceId + ": " + e.message);
  }
}

// The status → device state mapping, shared by the poll and by the
// registration that precedes it. Only the fields the device reports are
// returned; a category whose payload is missing returns null.
function parseStatus(cat, m, status) {
  if (cat === "switch" || cat === "outlet") {
    const relays = status.relays || [];
    const idx = m.relayIndex !== undefined ? m.relayIndex : 0;
    const r = relays[idx];
    if (!r) return null;
    const update = { on: r.ison === true };
    if (m.pm) {
      update.outlet_in_use = r.ison === true;
      const meter = (status.meters || [])[idx];
      if (meter) {
        if (meter.power !== undefined) update.power = meter.power;
        if (meter.voltage !== undefined) update.voltage = meter.voltage;
        if (meter.current !== undefined) update.current = meter.current;
        if (meter.total !== undefined) update.energy = meter.total;
      }
    }
    return update;
  }
  if (cat === "light") {
    const l = (status.lights || [])[0];
    if (!l) return null;
    const update = { on: l.ison === true };
    if (l.brightness !== undefined) update.brightness = l.brightness;
    if (l.temp !== undefined) update.color_temp = l.temp;
    return update;
  }
  if (
    cat === "sensor-ht" ||
    cat === "sensor-motion" ||
    cat === "sensor-contact"
  ) {
    const update = {};
    if (cat === "sensor-ht") {
      if (status.temperature !== undefined)
        update.temperature = status.temperature;
      if (status.humidity !== undefined) update.humidity = status.humidity;
    } else if (cat === "sensor-motion") {
      if (status.motion !== undefined) update.motion = status.motion === true;
      if (status.temperature !== undefined)
        update.temperature = status.temperature;
    } else {
      const raw =
        status.sensor ||
        (status.input !== undefined
          ? status.input === 1
            ? "closed"
            : "open"
          : null);
      if (raw !== null) update.contact = raw !== "open" && raw !== "1";
    }
    if (status.bat && status.bat.value !== undefined) {
      update.battery = status.bat.value;
      update.battery_low = status.bat.value < 20;
    }
    return update;
  }
  if (cat === "sensor-em") {
    const emeters = status.emeters || [];
    const idx = m.channel !== undefined ? m.channel : 0;
    const e = emeters[idx];
    if (!e) return null;
    const update = {};
    if (e.power !== undefined) update.power = e.power;
    if (e.voltage !== undefined) update.voltage = e.voltage;
    if (e.current !== undefined) update.current = e.current;
    if (e.total !== undefined) update.energy = e.total;
    return update;
  }
  return null;
}

function updateDeviceState(deviceId, m, status, api) {
  const update = parseStatus(m.cat, m, status);
  if (!update) return;

  const prev = lastStates.get(deviceId);
  if (!prev || Object.keys(update).some(k => update[k] !== prev[k])) {
    api.updateDeviceState(deviceId, update);
    lastStates.set(deviceId, { ...prev, ...update });
  }
}

// What a sensor is registered with when it does not report the value: the
// poll only ever sends what the device actually reported.
function sensorDefaults(cat, status) {
  const battery = status.bat
    ? { battery: status.bat.value, battery_low: status.bat.value < 20 }
    : { battery: 100, battery_low: false };
  if (cat === "sensor-ht") return { temperature: 0, humidity: 0, ...battery };
  if (cat === "sensor-motion") {
    return { motion: false, temperature: 0, ...battery };
  }
  if (cat === "sensor-contact") return { contact: true, ...battery };
  return { power: 0, voltage: 0, current: 0, energy: 0 };
}

async function fetchAndRegisterDevice(host, api) {
  let info;
  try {
    info = await httpGet(host, "/shelly");
  } catch (e) {
    log("warn", "Device unreachable at " + host + ": " + e.message);
    return;
  }

  const mac = info.mac || host.replace(/\./g, "-");
  const deviceType = classifyDevice(info);
  const cat = deviceType.cat;

  let status;
  try {
    status = await httpGet(host, "/status");
  } catch (e) {
    log("warn", "Status fetch failed for " + host + ": " + e.message);
    return;
  }

  if (cat === "switch" || cat === "outlet") {
    const relayCount = deviceType.relays || 1;
    const pm = deviceType.pm || false;
    const isOutlet = cat === "outlet";

    for (let i = 0; i < relayCount; i++) {
      const sid =
        relayCount > 1 ? buildDeviceId(mac, String(i)) : buildDeviceId(mac);
      const nameSuffix = relayCount > 1 ? " " + (i + 1) : "";
      const m = {
        ip: host,
        cat: isOutlet ? "outlet" : "switch",
        pm,
        relayIndex: i,
      };
      const name =
        (info.name || info.hostname || deviceType.model || "Shelly Device") +
        nameSuffix;

      const metered = isOutlet || pm;
      const type = metered ? "outlet" : "switch";
      const capabilities = metered
        ? ["on", "outlet_in_use", ...(pm ? ["power", "voltage", "current", "energy"] : [])]
        : ["on"];
      const state = {
        on: false,
        ...(metered ? { outlet_in_use: false } : {}),
        ...(parseStatus(m.cat, m, status) || {}),
      };

      api.registerDevice({ id: sid, name, type, capabilities, state, metadata: energyDescriptor(capabilities) });
      log("info",
        "Registered " + type + ": " + name + " (" + deviceType.model + ")",
      );
      meta.set(sid, m);
    }
  } else if (cat === "light") {
    const sid = buildDeviceId(mac);
    const m = { ip: host, cat: "light" };
    const l = (status.lights || [])[0] || {};
    const name = info.name || info.hostname || deviceType.model || "Shelly Device";

    const state = { on: false, ...(parseStatus(m.cat, m, status) || {}) };
    const capabilities = ["on", "brightness"];
    if (l.temp !== undefined) capabilities.push("color_temp");

    api.registerDevice({ id: sid, name, type: "light", capabilities, state });
    log("info", "Registered light: " + name + " (" + deviceType.model + ")");
    meta.set(sid, m);
  } else if (
    cat === "sensor-ht" ||
    cat === "sensor-motion" ||
    cat === "sensor-contact"
  ) {
    const sid = buildDeviceId(mac, "sensor");
    const name = info.name || info.hostname || deviceType.model || "Shelly Device";

    let capabilities;
    const m = { ip: host, cat };

    if (cat === "sensor-ht") {
      capabilities = ["temperature", "humidity", "battery", "battery_low"];
    } else if (cat === "sensor-motion") {
      capabilities = ["motion", "temperature", "battery", "battery_low"];
    } else {
      capabilities = ["contact", "battery", "battery_low"];
    }
    const state = {
      ...sensorDefaults(cat, status),
      ...(parseStatus(cat, m, status) || {}),
    };

    api.registerDevice({ id: sid, name, type: "sensor", capabilities, state });
    log("info",
      "Registered " + cat + ": " + name + " (" + deviceType.model + ")",
    );
    meta.set(sid, m);
  } else if (cat === "sensor-em") {
    const emeters = status.emeters || [];
    const ch = deviceType.channels || emeters.length || 2;
    const name = info.name || info.hostname || deviceType.model || "Shelly Device";

    for (let i = 0; i < ch && i < emeters.length; i++) {
      const m = { ip: host, cat: "sensor-em", channel: i };
      const sid = buildDeviceId(mac, "em-" + i);
      const state = {
        ...sensorDefaults(cat, status),
        ...(parseStatus(cat, m, status) || {}),
      };

      api.registerDevice({
        id: sid,
        name: name + " Ch" + (i + 1),
        type: "sensor",
        capabilities: ["power", "voltage", "current", "energy"],
        state,
        metadata: energyDescriptor(["power", "voltage", "current", "energy"]),
      });
      log("info", "Registered EM sensor: " + name + " Ch" + (i + 1));
      meta.set(sid, m);
    }
  } else {
    log("warn", "Unknown Shelly device type: " + info.type + " at " + host);
  }
}

// Test action: connect with the config the plugin currently holds.
async function testConfig() {
  const config = savedApi && typeof savedApi.getConfig === "function" ? savedApi.getConfig() || {} : {};
  const ips = (config.devices || []).filter(Boolean);
  if (ips.length === 0) return { ok: false, message: "No Shelly devices configured. Add at least one IP address." };

  const reachable = [];
  const unreachable = [];
  for (const ip of ips) {
    try {
      const info = await httpGet(ip, "/shelly");
      reachable.push((info && (info.name || info.hostname)) || ip);
    } catch {
      unreachable.push(ip);
    }
  }
  if (reachable.length === 0) return { ok: false, message: `No Shelly device answered at ${ips.join(", ")}.` };
  if (unreachable.length > 0) {
    return { ok: true, message: `Connected to ${reachable.join(", ")}. Unreachable: ${unreachable.join(", ")}.` };
  }
  return { ok: true, message: `Connected to ${reachable.join(", ")}.` };
}

// The subnets to try, most likely first. The host's own interfaces name
// the real LAN on a host that shares its network namespace (production runs
// network_mode: host); the well-known home ranges are the fallback for a
// container that only sees a docker bridge.
function detectSubnets() {
  const set = new Set();
  let own = null;
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    const skip = /^(lo|docker\d*|br-|veth|virbr)/.test(name);
    for (const address of ifaces[name] || []) {
      if (address.family !== "IPv4" && address.family !== 4) continue;
      if (address.internal) continue;
      if (own === null) own = address.address.replace(/\.\d+$/, "");
      if (skip) continue;
      if (!isPrivateIPv4(address.address)) continue;
      set.add(address.address.replace(/\.\d+$/, ""));
    }
  }
  for (const p of ["192.168.1", "192.168.0", "192.168.2", "10.0.0", "10.0.1"]) {
    set.add(p);
  }
  if (own) set.delete(own);
  return Array.from(set);
}

// RFC 1918 private ranges only — a public address is never the LAN.
function isPrivateIPv4(address) {
  const [a, b] = address.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// The sweep probes many addresses at once, so it waits less than a
// regular request does.
const PROBE_TIMEOUT = 2000;

function probeShelly(ip) {
  return httpGet(ip, "/shelly", PROBE_TIMEOUT).then(
    (info) => {
      // Plenty of devices answer 200 to every path; a Shelly's /shelly
      // document is what identifies it as one.
      if (info && typeof info === "object" && (info.type || info.mac || info.fw)) {
        return { name: info.name || info.hostname || `Shelly ${ip}`, ip };
      }
      return null;
    },
    () => null,
  );
}

// The hub gives a plugin action 20s to answer, so the sweep is given a
// budget inside it. The startup path passes a longer one, since it is not
// bound by the action timeout.
const DEFAULT_BUDGET_MS = 14000;

// "192.168.1.50" and "192.168.1.0/24" both name the 192.168.1 range, and a
// bare "192.168.1" is already one — stripping the last octet unconditionally
// would sweep 192.168.0 by mistake.
async function discoverShellyCandidates(budgetMs = DEFAULT_BUDGET_MS) {
  const prefixes = detectSubnets();

  const BATCH = 64;
  const deadline = Date.now() + budgetMs;

  for (const prefix of prefixes) {
    if (Date.now() >= deadline) break;
    const ips = [];
    for (let i = 1; i <= 254; i++) ips.push(prefix + "." + i);

    const found = [];
    const seen = new Set();
    for (let i = 0; i < ips.length; i += BATCH) {
      if (Date.now() >= deadline) break;
      const batch = ips.slice(i, i + BATCH);
      const results = await Promise.all(batch.map(probeShelly));
      for (const r of results) {
        if (r && !seen.has(r.ip)) { seen.add(r.ip); found.push(r); }
      }
    }

    // Devices found on this subnet end the search; the remaining subnets
    // are only worth sweeping when this one had nothing.
    if (found.length > 0) return found;
  }
  return [];
}
module.exports = {
  async start(config, api) {
    savedApi = api;
    log = (level, msg) => api.log(level, `[Shelly] ${msg}`);

    api.onAction(async (action, params) => {
      if (action === "discover") return { candidates: await discoverShellyCandidates() };
      if (action === "testConfig") return testConfig();
      throw new Error(`unknown action: ${action}`);
    });

    let ips = (config.devices || []).filter(Boolean);
    const pollInterval = (config.pollInterval || 10) * 1000;

    if (ips.length === 0) {
      log("info", "No Shelly device IPs configured; scanning the LAN...");
      try {
        // Startup is not bound by the action timeout, so the sweep may take
        // longer than the button-driven one.
        const candidates = await discoverShellyCandidates(60000);
        ips = candidates.map((c) => c.ip);
        if (ips.length) log("info", `Auto-discovered ${ips.length} Shelly device(s)`);
        else { log("warn", "No Shelly devices found on the LAN"); return; }
      } catch (err) {
        log("error", `Discovery failed: ${err.message}`);
        return;
      }
    }

    log("info", "Initializing Shelly plugin with " + ips.length + " device(s)");

    async function discoverAll() {
      for (const ip of ips) {
        if (discoveredIps.has(ip)) continue;
        discoveredIps.add(ip);
        await fetchAndRegisterDevice(ip, api);
      }
    }

    discoverAll().catch((e) => log("error", "Discovery error: " + e.message));

    pollTimer = setInterval(async () => {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        await Promise.all(
          [...meta].map(([deviceId, m]) => pollOneDevice(deviceId, m, api)),
        );
      } finally {
        pollInFlight = false;
      }
    }, pollInterval);
    pollTimer.unref();

    api.onCommand(async (deviceId, key, value) => {
      const m = meta.get(deviceId);
      if (!m) return;

      try {
        if (key === "on") {
          const action = value ? "turn=on" : "turn=off";
          const relayIdx = m.relayIndex !== undefined ? m.relayIndex : 0;
          await httpGet(m.ip, "/relay/" + relayIdx + "?" + action);
          api.updateDeviceState(deviceId, { on: value === true });
          if (m.pm)
            api.updateDeviceState(deviceId, { outlet_in_use: value === true });
        } else if (key === "brightness") {
          await httpGet(m.ip, "/color/0?brightness=" + Math.round(value));
          api.updateDeviceState(deviceId, { brightness: value });
        } else if (key === "color_temp") {
          await httpGet(m.ip, "/color/0?temp=" + Math.round(value));
          api.updateDeviceState(deviceId, { color_temp: value });
        }
      } catch (e) {
        log("error", "Command failed for " + deviceId + ": " + e.message);
      }
    });
  },

  stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    meta.clear();
     lastStates.clear();
     discoveredIps.clear();
  },

  setConfig(cfg) {
    this.stop();
    this.start(cfg, savedApi);
  },
};
