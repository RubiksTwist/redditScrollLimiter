// Talks to the Chrome Web Store API for the published extension. Not part of the package.
//
//   node scripts/webstore.js stats [days]    daily store numbers, 28 days by default
//   node scripts/webstore.js status          what is live and what is in review
//   node scripts/webstore.js upload <zip>    upload a new package as a draft
//   node scripts/webstore.js submit          send the draft to review, then publish it when approved
//
// CHROME_WEBSTORE_KEY holds the service account's JSON key with one added field, publisher_id.

const { createSign } = require("node:crypto");
const fs = require("node:fs");

const API = "https://chromewebstore.googleapis.com";
const ITEM_ID = "bcopejcpidfjbmljckhagbildkhfkemb";
const METRICS = ["impressions", "page-views", "installs", "uninstalls", "users", "users-7d"];
const UPLOAD_POLL_MS = 3000;
const UPLOAD_LIMIT_MS = 60000;

const COMMANDS = {
  stats: { scope: "chromewebstore.readonly", run: stats },
  status: { scope: "chromewebstore.readonly", run: status },
  upload: { scope: "chromewebstore", run: upload },
  submit: { scope: "chromewebstore", run: submit }
};

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

async function main() {
  const [name, argument] = process.argv.slice(2);
  if (!Object.hasOwn(COMMANDS, name ?? "")) {
    throw new Error(`Usage: node scripts/webstore.js ${Object.keys(COMMANDS).join("|")}`);
  }

  if (!process.env.CHROME_WEBSTORE_KEY) {
    throw new Error("CHROME_WEBSTORE_KEY is not set.");
  }

  const key = JSON.parse(process.env.CHROME_WEBSTORE_KEY);
  const { scope, run } = COMMANDS[name];
  const token = await signIn(key, scope);
  const item = `v2/publishers/${key.publisher_id}/items/${ITEM_ID}`;
  await run((method, path, options) => request(token, method, path, options), item, argument);
}

async function stats(call, item, days = "28") {
  const count = Number(days);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`Days must be a whole number above 0, got ${days}.`);
  }

  const last = new Date();
  const first = new Date(last.getTime() - count * 86400000);
  const query = new URLSearchParams({ pageSize: "1000" });
  for (const [field, date] of [["firstDate", first], ["lastDate", last]]) {
    query.set(`timeSpec.${field}.year`, date.getUTCFullYear());
    query.set(`timeSpec.${field}.month`, date.getUTCMonth() + 1);
    query.set(`timeSpec.${field}.day`, date.getUTCDate());
  }
  METRICS.forEach((metric) => query.append("metrics", metric));

  const { metricRows = [] } = await call("GET", `${item}:queryMetrics?${query}`);
  const rows = metricRows.map(({ date, metricValues }) => {
    const values = Object.fromEntries(metricValues.map(({ metric, value }) => [metric, Number(value)]));
    const day = [date.year, date.month, date.day].map((part) => String(part).padStart(2, "0")).join("-");
    return { day, ...Object.fromEntries(METRICS.map((metric) => [metric, values[metric] ?? 0])) };
  });
  console.table(rows.sort((a, b) => a.day.localeCompare(b.day)));
}

async function status(call, item) {
  const { publicKey, ...rest } = await call("GET", `${item}:fetchStatus`);
  console.log(JSON.stringify(rest, null, 2));
}

async function upload(call, item, zip) {
  if (!zip) {
    throw new Error("Name the zip to upload.");
  }

  let result = await call("POST", `upload/${item}:upload`, { body: fs.readFileSync(zip) });
  let state = result.uploadState;
  const deadline = Date.now() + UPLOAD_LIMIT_MS;
  while (state === "IN_PROGRESS" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, UPLOAD_POLL_MS));
    result = await call("GET", `${item}:fetchStatus`);
    state = result.lastAsyncUploadState;
  }

  if (state !== "SUCCEEDED") {
    throw new Error(`The upload ended as ${state}.`);
  }
  console.log(`Uploaded ${zip}${result.crxVersion ? ` as version ${result.crxVersion}` : ""}. It is a draft until you run submit.`);
}

async function submit(call, item) {
  const { state } = await call("POST", `${item}:publish`, { json: { blockOnWarnings: true } });
  console.log(`Submitted. State: ${state}.`);
}

async function signIn(key, scope) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = {
    iss: key.client_email,
    scope: `https://www.googleapis.com/auth/${scope}`,
    aud: key.token_uri,
    iat: now,
    exp: now + 600
  };
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode(claims)}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(key.private_key, "base64url");

  const response = await fetch(key.token_uri, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`
    })
  });
  if (!response.ok) {
    throw new Error(`Google refused the sign-in: HTTP ${response.status}.`);
  }
  return (await response.json()).access_token;
}

async function request(token, method, path, { body, json } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  if (json) {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(`${API}/${path}`, { method, headers, body: json ? JSON.stringify(json) : body });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${method} ${path.split("?")[0]} failed: HTTP ${response.status} ${text}`);
  }
  return JSON.parse(text);
}
